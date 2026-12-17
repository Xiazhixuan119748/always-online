import http from 'node:http';
import crypto from 'node:crypto';
import { z } from 'zod';
import { AgentDatabase } from '../../db/index.js';
import type { MemoryStore } from '../../core/memory.js';
import type { SkillRegistry } from '../../core/skills.js';
import type { ModelRouter } from '../../core/llm.js';
import type { AgentHarness } from '../../core/harness.js';
import { extractExpressInfo } from '../pull/express.js';
import { verifyImapConnection } from '../pull/imap.js';
import type { PullConnectorScheduler } from '../pull/scheduler.js';
import type { McpManager } from '../../mcp/client.js';
import { getConnectionsView, saveConnectionsUpdate, type ConnectionsUpdate } from '../../config/writer.js';
import {
  buildOAuthAuthorizeUrl,
  handleOAuthCallback,
  listOAuthStatuses,
  type OAuthProviderId,
} from '../../auth/oauth.js';
import {
  createComposioAuthorizeUrl,
  isComposioConfigured,
  listComposioToolkits,
} from '../../auth/composio.js';
import {
  pollWechatQrStatus,
  requestWechatQrCode,
  type WechatClawBotChannel,
} from '../../channels/wechat-clawbot.js';
import { getFeishuCliStatus, startFeishuCliQuickCreate } from '../../auth/feishu-cli.js';
import {
  beginDouyinQrLogin,
  getDouyinAuthStatus,
  logoutDouyin,
  pollDouyinQrLogin,
} from '../../auth/douyin-cli.js';
import { getXhsStatus, isXhsConnected, launchXhsQrLogin, logoutXhs } from '../../auth/xhs-login.js';
import { getAgentMailStatus, startAgentMailLogin } from '../../auth/agent-mail.js';
import { DASHBOARD_HTML } from '../../web/dashboard.js';
import { USER_UI_HTML } from '../../web/user-ui.js';
import { loadRuntimeSettings, saveRuntimeSettings, type RuntimeSettings } from '../../core/settings.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('http-ingest');

/** Agent-written reasons look like "目的（策略说明）": split them so the popup can show each part properly. */
export function splitApprovalReason(reason: string): { summary: string; policyNote: string } {
  const m = reason.match(/^([\s\S]*?)（([^（）]*)）$/);
  return m ? { summary: m[1].trim(), policyNote: m[2].trim() } : { summary: reason.trim(), policyNote: '' };
}

const IngestPayloadSchema = z.object({
  sourceType: z
    .enum(['sms', 'email', 'express', 'calendar', 'im_bridge', 'rss', 'github', 'custom'])
    .default('custom'),
  sourceId: z.string().min(1).default('webhook'),
  externalId: z.string().optional(),
  title: z.string().min(1),
  content: z.string().default(''),
  sender: z.string().optional(),
  url: z.string().optional(),
  occurredAt: z.string().optional(),
  priority: z.enum(['P0', 'P1', 'P2']).optional(),
  rawMeta: z.record(z.unknown()).optional(),
});

/**
 * Universal Push Ingestion Gateway + Local Interactive Web Dashboard.
 *
 * Public / Local Dashboard endpoints:
 * - GET  /                         Interactive Web Dashboard
 * - GET  /health                   Health & usage check
 * - GET  /api/v1/state             Live 5-primitive snapshot
 * - POST /api/v1/chat              Send interactive chat from Web UI
 * - POST /api/v1/simulate          Simulate an incoming event from Web UI
 * - POST /api/v1/digest/trigger    Trigger an immediate digest synthesis
 * - POST /api/v1/approvals/:id     Approve or reject a Deferred Tool Call
 * - DELETE /api/v1/timers/:id      Delete a timer
 * - GET/PUT /api/v1/memory         Read/update memory markdown files
 *
 * Authenticated External Webhook endpoints (Bearer INGEST_TOKEN):
 * - POST /api/v1/ingest            Standard normalized event ingest
 * - POST /api/v1/ingest/sms        Direct adapter for Android SmsForwarder / iOS Shortcuts
 * - POST /api/v1/ingest/onebot     Direct adapter for OneBot v11 (NapCatQQ / LLOneBot)
 */
export class HttpIngestServer {
  private server: http.Server | null = null;

  constructor(
    private readonly config: {
      host: string;
      port: number;
      token: string;
      llmConfigured: boolean;
      smartModel?: string;
    },
    private readonly db: AgentDatabase,
    private readonly memory: MemoryStore,
    private readonly skills: SkillRegistry,
    private readonly onEventEnqueued: () => void,
    private readonly wechatChannel?: WechatClawBotChannel,
    private readonly router?: ModelRouter,
    private readonly harness?: AgentHarness,
    private readonly pullScheduler?: PullConnectorScheduler,
    private readonly mcp?: McpManager
  ) {}

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(this.config.port, this.config.host, () => {
        log.info(
          `Web Dashboard & Ingest Gateway listening on http://${this.config.host}:${this.config.port}`
        );
        resolve();
      });
    });
  }

  private async readJsonBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 1024 * 1024) {
        throw new Error('Payload too large (max 1MB)');
      }
      chunks.push(buf);
    }
    const raw = Buffer.concat(chunks).toString('utf-8').trim();
    return raw ? JSON.parse(raw) : {};
  }

  private sendJson(res: http.ServerResponse, status: number, data: unknown) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }

  private isAuthorized(req: http.IncomingMessage): boolean {
    const auth = req.headers.authorization ?? '';
    return auth === `Bearer ${this.config.token}`;
  }

  private enqueueNormalized(parsed: z.infer<typeof IngestPayloadSchema>) {
    const hash = crypto
      .createHash('sha256')
      .update(`${parsed.sourceType}:${parsed.sourceId}:${parsed.title}:${parsed.content}`)
      .digest('hex')
      .slice(0, 24);
    const idempotencyKey = parsed.externalId
      ? `${parsed.sourceType}:${parsed.sourceId}:${parsed.externalId}`
      : `${parsed.sourceType}:${parsed.sourceId}:${hash}`;

    const result = this.db.enqueueEvent({
      idempotencyKey,
      sourceType: parsed.sourceType,
      sourceId: parsed.sourceId,
      title: parsed.title,
      content: parsed.content,
      sender: parsed.sender,
      url: parsed.url,
      occurredAt: parsed.occurredAt,
      priority: parsed.priority,
      rawMeta: parsed.rawMeta,
    });

    // Automatically extract express tracking numbers & pickup codes (0 Tokens)
    if (result.inserted) {
      const express = extractExpressInfo(`${parsed.title} ${parsed.content}`);
      for (const pkg of express.trackingNumbers) {
        this.db.upsertPackage({
          trackingNumber: pkg.number,
          carrier: pkg.carrier,
          pickupCode: express.pickupCode,
          lastStatus: parsed.content.slice(0, 240) || parsed.title,
          sourceEventId: result.id ?? undefined,
        });
      }
      this.onEventEnqueued();
    }

    return result;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const pathname = url.pathname;

    try {
      // === Consumer User UI (Default Entry) ===
      if (req.method === 'GET' && pathname === '/') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(USER_UI_HTML);
        return;
      }

      // === Architecture / Admin 5-Primitive Dashboard ===
      if (req.method === 'GET' && pathname === '/admin') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(DASHBOARD_HTML);
        return;
      }

      // === Chat Sessions CRUD ===
      if (req.method === 'GET' && pathname === '/api/v1/sessions') {
        this.sendJson(res, 200, { sessions: this.db.listSessions(40) });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/v1/sessions') {
        const body = (await this.readJsonBody(req)) as { title?: string };
        const title = String(body.title ?? '').trim() || '新对话';
        const session = this.db.createSession(title);
        this.sendJson(res, 201, { ok: true, session });
        return;
      }

      if (
        req.method === 'POST' &&
        pathname.startsWith('/api/v1/sessions/') &&
        pathname.endsWith('/clear')
      ) {
        const id = decodeURIComponent(
          pathname.slice('/api/v1/sessions/'.length, pathname.length - '/clear'.length)
        );
        const result = this.db.clearSessionMessages(id || 'main');
        this.sendJson(res, 200, { ok: true, sessionId: id || 'main', ...result });
        return;
      }

      if (req.method === 'DELETE' && pathname.startsWith('/api/v1/sessions/')) {
        const id = decodeURIComponent(pathname.slice('/api/v1/sessions/'.length));
        const ok = this.db.deleteSession(id);
        this.sendJson(res, 200, { ok });
        return;
      }

      // === Clean Chat History for User UI ===
      if (req.method === 'GET' && pathname === '/api/v1/chat-history') {
        const sessionId = url.searchParams.get('sessionId') || 'main';
        const isMain = sessionId === 'main';
        const inbox = this.db.listAllInboxEvents(120);
        const outbox = this.db.listRecentOutbox(120);
        const approvals = new Map(this.db.listApprovals(30).map((a) => [a.id, a]));
        const fbMap = this.db.listFeedbackMap();

        const userMsgs = inbox
          .filter(
            (e) =>
              ['web_message', 'feishu_message', 'wechat_message', 'telegram_message'].includes(
                e.source_type
              ) && (isMain ? !e.session_id : e.session_id === sessionId)
          )
          .map((e) => ({
            id: `u:${e.id}`,
            role: 'user' as const,
            title: '',
            content: e.content,
            createdAt: e.created_at,
          }));

        const agentMsgs = outbox
          .filter(
            (o) =>
              !o.title.includes('Watchdog') &&
              !o.card_meta?.includes('"hidden":true') &&
              (isMain ? !o.session_id : o.session_id === sessionId)
          )
          .map((o) => {
            const meta = o.card_meta ? (JSON.parse(o.card_meta) as Record<string, unknown>) : {};
            const approvalId = meta.approvalId ? String(meta.approvalId) : undefined;
            return {
              id: `a:${o.id}`,
              outboxId: o.id,
              role: 'agent' as const,
              title: o.title,
              content: o.body,
              createdAt: o.created_at,
              approvalId,
              approvalStatus: approvalId ? approvals.get(approvalId)?.status : undefined,
              approvalSummary: approvalId
                ? splitApprovalReason(approvals.get(approvalId)?.reason ?? '').summary
                : undefined,
              approvalTool: approvalId ? approvals.get(approvalId)?.tool_name : undefined,
              feedback: fbMap.get(o.id) ?? null,
            };
          });

        const since = url.searchParams.get('since') || '';
        const messages = [...userMsgs, ...agentMsgs]
          .filter((m) => !since || m.createdAt >= since)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
        const pendingCount = inbox.filter(
          (e) =>
            [
              'web_message',
              'feishu_message',
              'wechat_message',
              'telegram_message',
              'timer_fired',
              'approval_callback',
            ].includes(e.source_type) &&
            (isMain ? !e.session_id : e.session_id === sessionId) &&
            (e.status === 'pending' || e.status === 'processing')
        ).length;

        this.sendJson(res, 200, {
          llmConfigured: this.config.llmConfigured,
          smartModel: this.router?.getModelName('smart') ?? this.config.smartModel ?? '',
          usageToday: this.db.getUsageSummaryToday(),
          feedbackStats: this.db.getFeedbackStats(),
          pendingCount,
          sessionId,
          messages,
        });
        return;
      }

      // === SSE Streaming Chat Endpoint ===
      if (req.method === 'POST' && pathname === '/api/v1/chat/stream') {
        const body = (await this.readJsonBody(req)) as { text?: string; sessionId?: string };
        const text = String(body.text ?? '').trim();
        const sessionId = body.sessionId && body.sessionId !== 'main' ? String(body.sessionId) : undefined;
        if (!text) return this.sendJson(res, 400, { error: 'text is required' });
        if (!this.harness) return this.sendJson(res, 503, { error: 'Harness unavailable' });

        req.socket?.setNoDelay(true);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        res.write(': stream-open\n\n');

        const emit = (event: string, data: unknown) => {
          if (!res.writableEnded) {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
          }
        };

        await this.harness.streamWebChat(text, emit, sessionId);
        if (!res.writableEnded) res.end();
        return;
      }

      // === Hot-Switch Smart Model ===
      if (req.method === 'GET' && pathname === '/api/v1/models') {
        const currentSmart = this.router?.getModelName('smart') ?? this.config.smartModel ?? '';
        const currentFast = this.router?.getModelName('fast') ?? '';
        const presets = [
          'gpt-6.2-astra',
          'gpt-6.2-sol',
          'gpt-6.1-sol',
          'gpt-6-astra',
          'gpt-6-sol',
          'gpt-5.6-sol',
        ];
        if (currentSmart && !presets.includes(currentSmart)) presets.unshift(currentSmart);
        this.sendJson(res, 200, {
          smartModel: currentSmart,
          fastModel: currentFast,
          models: presets,
        });
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/v1/models') {
        const body = (await this.readJsonBody(req)) as { smartModel?: string };
        const model = String(body.smartModel ?? '').trim();
        if (!model) return this.sendJson(res, 400, { error: 'smartModel is required' });
        this.router?.setSmartModel(model);
        saveConnectionsUpdate({ smartModel: model });
        this.sendJson(res, 200, { ok: true, smartModel: model });
        return;
      }

      // === Online Eval Feedback (👍 / 👎) ===
      if (req.method === 'POST' && pathname === '/api/v1/feedback') {
        const body = (await this.readJsonBody(req)) as {
          outboxId?: string;
          rating?: 'up' | 'down';
          note?: string;
        };
        const outboxId = String(body.outboxId ?? '').trim();
        const rating = body.rating === 'down' ? 'down' : 'up';
        if (!outboxId) return this.sendJson(res, 400, { error: 'outboxId is required' });

        this.db.recordFeedback(outboxId, rating, body.note);

        // If user clicked 👎, automatically append a learning hint to memory/PROFILE.md
        if (rating === 'down') {
          const item = this.db.getOutboxById(outboxId);
          if (item) {
            this.memory.writeFile(
              'PROFILE.md',
              `- [用户踩反馈 ${new Date().toISOString().slice(0, 10)}] 减少或优化类似推送：「${item.title}」`,
              'append'
            );
          }
        }

        this.sendJson(res, 200, {
          ok: true,
          stats: this.db.getFeedbackStats(),
        });
        return;
      }

      // === Health ===
      if (req.method === 'GET' && pathname === '/health') {
        this.sendJson(res, 200, {
          ok: true,
          timestamp: new Date().toISOString(),
          usageToday: this.db.getUsageSummaryToday(),
          activeTimers: this.db.listTimers().length,
        });
        return;
      }

      // === WeChat ClawBot Official QR Code Login (Tencent iLink Protocol) ===
      if (req.method === 'GET' && pathname === '/api/v1/wechat/qrcode') {
        const qr = await requestWechatQrCode();
        this.sendJson(res, 200, { ok: true, ...qr });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/v1/wechat/qrcode-status') {
        const qrcode = url.searchParams.get('qrcode') ?? '';
        if (!qrcode) return this.sendJson(res, 400, { error: 'qrcode required' });
        const result = await pollWechatQrStatus(qrcode);
        if (result.status === 'confirmed' && result.creds) {
          this.db.upsertConnectorConfig('wechat', result.creds as unknown as Record<string, unknown>);
          this.wechatChannel?.activateWithCreds(result.creds);
        }
        this.sendJson(res, 200, {
          ok: true,
          status: result.status,
          connected: result.status === 'confirmed',
        });
        return;
      }

      // === Feishu Official CLI Quick-Create/Select Flow ===
      if (req.method === 'POST' && pathname === '/api/v1/feishu-cli/init') {
        const { authUrl } = await startFeishuCliQuickCreate();
        this.sendJson(res, 200, { ok: true, authUrl });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/v1/feishu-cli/status') {
        const st = getFeishuCliStatus();
        if (st.connected) {
          this.db.upsertConnectorConfig('feishu', { via: 'lark-cli', verified: true });
        }
        this.sendJson(res, 200, { ok: true, ...st });
        return;
      }

      // === Douyin Official CLI QR Code Login ===
      if (req.method === 'GET' && pathname === '/api/v1/douyin/qrcode') {
        const qr = await beginDouyinQrLogin();
        this.sendJson(res, 200, { ok: true, ...qr });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/v1/douyin/qrcode-status') {
        const st = await pollDouyinQrLogin();
        if (st.connected) {
          this.db.upsertConnectorConfig('douyin', { verified: true });
        }
        this.sendJson(res, 200, { ok: true, ...st });
        return;
      }

      // === Xiaohongshu Zero-Input QR Window Login ===
      if (req.method === 'POST' && pathname === '/api/v1/xiaohongshu/login') {
        const info = launchXhsQrLogin();
        this.sendJson(res, 200, { ok: true, ...info });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/v1/xiaohongshu/status') {
        const st = getXhsStatus();
        if (st.connected) {
          this.db.upsertConnectorConfig('xiaohongshu', { verified: true });
          void this.mcp?.connectSingle({
            name: 'xiaohongshu',
            command: 'npx',
            args: ['-y', 'rednote-mcp'],
          });
        }
        this.sendJson(res, 200, { ok: true, ...st });
        return;
      }

      // === QQ Agent Mail (@agent.qq.com) One-Click OAuth ===
      if (req.method === 'POST' && pathname === '/api/v1/agent-mail/login') {
        const { authUrl } = await startAgentMailLogin(() => {
          this.pullScheduler?.startOrRestartAgentMail();
        });
        this.sendJson(res, 200, { ok: true, authUrl });
        return;
      }
      if (req.method === 'GET' && pathname === '/api/v1/agent-mail/status') {
        const st = await getAgentMailStatus();
        if (st.connected) {
          this.db.upsertConnectorConfig('agent-mail', {
            email: st.email,
            verified: true,
          });
          this.pullScheduler?.startOrRestartAgentMail();
        }
        this.sendJson(res, 200, { ok: true, ...st });
        return;
      }

      // === Unified Connector Store API ===
      if (req.method === 'GET' && pathname === '/api/v1/connector-store') {
        const origin = `http://${req.headers.host ?? `127.0.0.1:${this.config.port}`}`;
        const connView = getConnectionsView();
        const saved = new Map(this.db.listConnectorConfigs().map((c) => [c.id, c]));
        const oauthMap = new Map(listOAuthStatuses(this.db, origin).map((o) => [o.id, o]));
        const composioToolkits = await listComposioToolkits();
        const composioMap = new Map(composioToolkits.map((t) => [t.slug, t.connected]));

        const connectedIds = new Set<string>();
        for (const [id, row] of saved) {
          if (id === 'wechat') {
            try {
              const cfg = JSON.parse(row.config_json) as { botToken?: string };
              if (cfg.botToken) connectedIds.add('wechat');
            } catch {
              // ignore
            }
          } else if (id === 'douyin' || id === 'xiaohongshu') {
            // Checked live below via actual CLI / cookie status
          } else {
            connectedIds.add(id);
          }
        }
        const dyStatus = await getDouyinAuthStatus();
        if (dyStatus.loggedIn) connectedIds.add('douyin');
        if (isXhsConnected()) connectedIds.add('xiaohongshu');
        const amStatus = await getAgentMailStatus();
        if (amStatus.connected) connectedIds.add('agent-mail');
        if (
          connView.feishu.configured ||
          oauthMap.get('feishu')?.connected ||
          getFeishuCliStatus().connected
        ) {
          connectedIds.add('feishu');
        }
        if (connView.imap.enabled && connView.imap.host.includes('qq')) connectedIds.add('qq-mail');
        if (connView.imap.enabled && connView.imap.host.includes('163')) connectedIds.add('163-mail');
        if (composioMap.get('gmail') || oauthMap.get('google')?.connected) connectedIds.add('gmail');

        this.sendJson(res, 200, {
          composioConfigured: isComposioConfigured(),
          connectedIds: Array.from(connectedIds),
          ingestBase: origin,
          ingestToken: connView.ingest.token,
          rssFeeds: connView.rss.feeds,
        });
        return;
      }

      const storeConnectMatch = pathname.match(/^\/api\/v1\/connector-store\/([a-z0-9_-]+)\/connect$/i);
      if (req.method === 'POST' && storeConnectMatch) {
        const id = storeConnectMatch[1];
        const body = (await this.readJsonBody(req)) as Record<string, unknown>;

        if (id === 'qq-mail' || id === '163-mail') {
          const email = String(body.email || '').trim();
          const authCode = String(body.authCode || '').trim();
          if (!email.includes('@') || !authCode) {
            return this.sendJson(res, 400, { error: '请填写完整的邮箱地址和 IMAP 授权码' });
          }
          const host = id === 'qq-mail' ? 'imap.qq.com' : 'imap.163.com';
          // Verify real IMAP credentials before marking connected
          await verifyImapConnection({ host, port: 993, user: email, pass: authCode });
          saveConnectionsUpdate({
            imap: { enabled: true, host, port: 993, user: email, pass: authCode },
          });
          // Hot-start periodic email polling immediately (every 5 minutes) with zero restart
          this.pullScheduler?.startOrRestartImap(5);
        } else if (id === 'feishu') {
          const appId = String(body.appId || '').trim();
          const appSecret = String(body.appSecret || '').trim();
          if (!appId || !appSecret) {
            return this.sendJson(res, 400, { error: '请填写飞书 App ID 和 App Secret，或点击上方一键创建飞书 CLI 应用' });
          }
          saveConnectionsUpdate({
            feishu: {
              appId,
              appSecret,
              defaultChatId: body.chatId ? String(body.chatId).trim() : undefined,
            },
          });
        } else if (id === 'qq') {
          const appId = String(body.appId || '').trim();
          const appSecret = String(body.appSecret || '').trim();
          if (!appId || !appSecret) {
            return this.sendJson(res, 400, { error: '请先扫码创建 QQ 机器人并填入 AppID 与 AppSecret' });
          }
        } else if (id === 'douyin') {
          return this.sendJson(res, 400, {
            error: '尚未检测到本机已安装并扫码登录的 douyin-open-cli，请先完成安装和抖音 App 扫码授权',
          });
        } else if (id === 'xiaohongshu') {
          const endpoint = String(body.token || '').trim();
          if (!endpoint.startsWith('http')) {
            return this.sendJson(res, 400, { error: '请填写有效的小红书 MCP 地址或 RSSHub 链接' });
          }
        } else if (id === 'kuaidi100') {
          const key = String(body.token || '').trim();
          if (!key) {
            return this.sendJson(res, 400, { error: '请填写从快递100开放平台获取的授权 Key' });
          }
          saveConnectionsUpdate({ kuaidi100Key: key });
        } else if (id === 'composio' && body.apiKey) {
          saveConnectionsUpdate({ composioApiKey: String(body.apiKey) });
        }

        this.db.upsertConnectorConfig(id, body);
        this.sendJson(res, 200, { ok: true, id });
        return;
      }

      const storeDelMatch = pathname.match(/^\/api\/v1\/connector-store\/([a-z0-9_-]+)$/i);
      if (req.method === 'DELETE' && storeDelMatch) {
        const id = storeDelMatch[1];
        this.db.deleteConnectorConfig(id);
        if (id === 'qq-mail' || id === '163-mail') {
          saveConnectionsUpdate({ imap: { enabled: false } });
          this.pullScheduler?.stopImap();
        } else if (id === 'agent-mail') {
          this.pullScheduler?.stopAgentMail();
        } else if (id === 'douyin') {
          await logoutDouyin();
        } else if (id === 'xiaohongshu') {
          logoutXhs();
          await this.mcp?.disconnect('xiaohongshu');
        } else if (id === 'rss') {
          saveConnectionsUpdate({ rss: { enabled: false } });
        } else if (id === 'github') {
          saveConnectionsUpdate({ github: { enabled: false } });
        }
        this.sendJson(res, 200, { ok: true });
        return;
      }

      // === Connections Config + Composio One-Click OAuth ===
      if (req.method === 'GET' && pathname === '/api/v1/connections') {
        const origin = `http://${req.headers.host ?? `127.0.0.1:${this.config.port}`}`;
        const composioToolkits = await listComposioToolkits();
        this.sendJson(res, 200, {
          ...getConnectionsView(),
          composioConfigured: isComposioConfigured(),
          composioToolkits,
          oauth: listOAuthStatuses(this.db, origin),
        });
        return;
      }
      if (req.method === 'PUT' && pathname === '/api/v1/connections') {
        const body = (await this.readJsonBody(req)) as ConnectionsUpdate;
        saveConnectionsUpdate(body);
        const origin = `http://${req.headers.host ?? `127.0.0.1:${this.config.port}`}`;
        const composioToolkits = await listComposioToolkits();
        this.sendJson(res, 200, {
          ok: true,
          message: '配置已保存并立即生效！',
          connections: {
            ...getConnectionsView(),
            composioConfigured: isComposioConfigured(),
            composioToolkits,
            oauth: listOAuthStatuses(this.db, origin),
          },
        });
        return;
      }

      // === Composio One-Click OAuth Redirect (Zero Developer App Setup) ===
      const composioMatch = pathname.match(/^\/api\/v1\/composio\/([a-z0-9_-]+)\/connect$/i);
      if (req.method === 'GET' && composioMatch) {
        const toolkit = composioMatch[1].toLowerCase();
        const origin = `http://${req.headers.host ?? `127.0.0.1:${this.config.port}`}`;
        const callbackUrl = `${origin}/?connected=${encodeURIComponent(toolkit)}`;
        const redirectUrl = await createComposioAuthorizeUrl(toolkit, callbackUrl);
        res.writeHead(302, { Location: redirectUrl });
        res.end();
        return;
      }

      // === OAuth Start (302 Redirect to Official Consent Page) ===
      const oauthStartMatch = pathname.match(/^\/api\/v1\/oauth\/(feishu|google|github|microsoft)\/start$/);
      if (req.method === 'GET' && oauthStartMatch) {
        const provider = oauthStartMatch[1] as OAuthProviderId;
        const origin = `http://${req.headers.host ?? `127.0.0.1:${this.config.port}`}`;
        const authUrl = buildOAuthAuthorizeUrl(provider, origin);
        res.writeHead(302, { Location: authUrl });
        res.end();
        return;
      }

      // === OAuth Callback (Exchange Code -> Save Token -> Redirect Home) ===
      const oauthCbMatch = pathname.match(/^\/api\/v1\/oauth\/(feishu|google|github|microsoft)\/callback$/);
      if (req.method === 'GET' && oauthCbMatch) {
        const provider = oauthCbMatch[1] as OAuthProviderId;
        const code = url.searchParams.get('code') ?? '';
        const state = url.searchParams.get('state') ?? '';
        const errParam = url.searchParams.get('error');
        if (errParam) {
          res.writeHead(302, { Location: `/?oauth_error=${encodeURIComponent(errParam)}` });
          res.end();
          return;
        }
        await handleOAuthCallback(provider, code, state, this.db);
        res.writeHead(302, { Location: `/?connected=${encodeURIComponent(provider)}` });
        res.end();
        return;
      }

      // === OAuth Disconnect ===
      const oauthDelMatch = pathname.match(/^\/api\/v1\/oauth\/(feishu|google|github|microsoft)$/);
      if (req.method === 'DELETE' && oauthDelMatch) {
        const provider = oauthDelMatch[1] as OAuthProviderId;
        this.db.deleteOAuthToken(provider);
        this.sendJson(res, 200, { ok: true });
        return;
      }

      // === Runtime Settings (Live-Effective, Persisted in SQLite) ===
      if (req.method === 'GET' && pathname === '/api/v1/settings') {
        this.sendJson(res, 200, { ok: true, settings: loadRuntimeSettings(this.db) });
        return;
      }

      if (req.method === 'PUT' && pathname === '/api/v1/settings') {
        const body = (await this.readJsonBody(req)) as Partial<RuntimeSettings>;
        const saved = saveRuntimeSettings(this.db, body);
        this.sendJson(res, 200, { ok: true, settings: saved });
        return;
      }

      // === Live Dashboard State ===
      if (req.method === 'GET' && pathname === '/api/v1/state') {
        this.sendJson(res, 200, {
          llmConfigured: this.config.llmConfigured,
          smartModel: this.router?.getModelName('smart') ?? this.config.smartModel ?? '',
          usageToday: this.db.getUsageSummaryToday(),
          feedbackStats: this.db.getFeedbackStats(),
          deadLetterCount: this.db.getDeadLetterCount(),
          deadLetterEvents: this.db.listDeadLetterEvents(20),
          inbox: this.db.listAllInboxEvents(40),
          outbox: this.db.listRecentOutbox(40),
          approvals: this.db.listApprovals(20),
          timers: this.db.listTimers(),
          packages: this.db.listPackages(),
          health: this.db.listConnectorHealth(),
          memoryFiles: this.memory.listFiles(),
          skills: this.skills.list().map((s) => ({ name: s.name, description: s.description })),
        });
        return;
      }

      // === Web Chat ===
      if (req.method === 'POST' && pathname === '/api/v1/chat') {
        const body = (await this.readJsonBody(req)) as { text?: string; sessionId?: string };
        const text = String(body.text ?? '').trim();
        const sessionId = body.sessionId && body.sessionId !== 'main' ? String(body.sessionId) : undefined;
        if (!text) return this.sendJson(res, 400, { error: 'text is required' });
        if (sessionId) this.db.touchSession(sessionId, text);

        const resEnq = this.db.enqueueEvent({
          idempotencyKey: `web:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`,
          sourceType: 'web_message',
          sourceId: 'web-dashboard',
          title: text.slice(0, 60),
          content: text,
          sender: 'web_user',
          rawMeta: { channel: 'feishu' },
          sessionId,
        });
        this.onEventEnqueued();
        this.sendJson(res, 201, { ok: true, eventId: resEnq.id });
        return;
      }

      // === Web Simulator ===
      if (req.method === 'POST' && pathname === '/api/v1/simulate') {
        const json = await this.readJsonBody(req);
        const parsed = IngestPayloadSchema.parse(json);
        const result = this.enqueueNormalized({
          ...parsed,
          externalId: `sim-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        });
        this.sendJson(res, 201, { ok: true, eventId: result.id });
        return;
      }

      // === Manual Digest Trigger ===
      if (req.method === 'POST' && pathname === '/api/v1/digest/trigger') {
        const now = new Date().toISOString();
        this.db.enqueueEvent({
          idempotencyKey: `manual-digest:${now}`,
          sourceType: 'timer_fired',
          sourceId: 'manual-digest',
          title: '手动触发简报',
          content: JSON.stringify({ action: 'digest', title: '即时信息简报' }),
        });
        this.onEventEnqueued();
        this.sendJson(res, 200, { ok: true });
        return;
      }

      // === Pending approvals for the in-app approval popup ===
      if (req.method === 'GET' && pathname === '/api/v1/approvals') {
        const items = this.db.listPendingApprovals().map((r) => {
          let args: unknown = {};
          let snap: { sessionId?: string } = {};
          try {
            args = JSON.parse(r.tool_args);
          } catch {
            // keep {}
          }
          try {
            snap = JSON.parse(r.context_snapshot) as { sessionId?: string };
          } catch {
            // keep {}
          }
          const { summary, policyNote } = splitApprovalReason(r.reason);
          return {
            id: r.id,
            toolName: r.tool_name,
            args,
            summary,
            policyNote,
            createdAt: r.created_at,
            sessionId: snap.sessionId && snap.sessionId !== 'main' ? snap.sessionId : 'main',
            trustable: AgentDatabase.TRUSTABLE_TOOLS.has(r.tool_name),
          };
        });
        this.sendJson(res, 200, { items, trust: this.db.listActiveApprovalTrust() });
        return;
      }

      // === Revoke a conversation's trust window ===
      if (req.method === 'DELETE' && pathname.startsWith('/api/v1/approval-trust/')) {
        const key = decodeURIComponent(pathname.slice('/api/v1/approval-trust/'.length));
        this.sendJson(res, 200, { ok: true, revoked: this.db.revokeApprovalTrust(key) });
        return;
      }

      // === Web Approval Decision ===
      if (req.method === 'POST' && pathname.startsWith('/api/v1/approvals/')) {
        const approvalId = decodeURIComponent(pathname.slice('/api/v1/approvals/'.length));
        const body = (await this.readJsonBody(req)) as { decision?: string; trustMinutes?: number };
        const decision = body.decision === 'approved' ? 'approved' : 'rejected';

        // "Approve and trust this conversation": opt-in, time-boxed, run_shell only (never external side effects)
        let trustUntil: string | null = null;
        const trustMinutes = Number(body.trustMinutes);
        if (decision === 'approved' && Number.isFinite(trustMinutes) && trustMinutes > 0) {
          const row = this.db.getApproval(approvalId);
          if (row && row.status === 'pending') {
            let sessionKey = 'main';
            try {
              const snap = JSON.parse(row.context_snapshot) as { sessionId?: string };
              if (snap.sessionId) sessionKey = snap.sessionId;
            } catch {
              // default main
            }
            trustUntil = this.db.grantApprovalTrust(sessionKey, row.tool_name, trustMinutes)?.expiresAt ?? null;
          }
        }

        this.db.enqueueEvent({
          idempotencyKey: `web-approval:${approvalId}:${decision}`,
          sourceType: 'approval_callback',
          sourceId: 'web-dashboard',
          title: `Approval ${decision}`,
          content: JSON.stringify({ approvalId, decision }),
          rawMeta: { approvalId, decision },
        });
        this.onEventEnqueued();
        this.sendJson(res, 200, { ok: true, trustUntil });
        return;
      }

      // === Delete Timer ===
      if (req.method === 'DELETE' && pathname.startsWith('/api/v1/timers/')) {
        const id = decodeURIComponent(pathname.slice('/api/v1/timers/'.length));
        const deleted = this.db.deleteTimer(id);
        this.sendJson(res, 200, { ok: deleted });
        return;
      }

      // === Read / Write Memory ===
      if (req.method === 'GET' && pathname === '/api/v1/memory') {
        const file = url.searchParams.get('file') || 'PROFILE.md';
        this.sendJson(res, 200, { file, content: this.memory.readFile(file) ?? '' });
        return;
      }
      if (req.method === 'PUT' && pathname === '/api/v1/memory') {
        const body = (await this.readJsonBody(req)) as { file?: string; content?: string };
        if (!body.file || typeof body.content !== 'string') {
          return this.sendJson(res, 400, { error: 'file and content required' });
        }
        this.memory.writeFile(body.file, body.content, 'overwrite');
        this.sendJson(res, 200, { ok: true });
        return;
      }

      // === Authenticated Standard Push Ingest ===
      if (req.method === 'POST' && pathname === '/api/v1/ingest') {
        if (!this.isAuthorized(req)) return this.sendJson(res, 401, { error: 'Unauthorized' });
        const json = await this.readJsonBody(req);
        const parsed = IngestPayloadSchema.parse(json);
        const result = this.enqueueNormalized(parsed);
        this.sendJson(res, result.inserted ? 201 : 200, {
          ok: true,
          duplicate: !result.inserted,
          eventId: result.id,
        });
        return;
      }

      // === Authenticated SMS Adapter (Android SmsForwarder / iOS Shortcuts) ===
      if (req.method === 'POST' && pathname === '/api/v1/ingest/sms') {
        if (!this.isAuthorized(req)) return this.sendJson(res, 401, { error: 'Unauthorized' });
        const body = (await this.readJsonBody(req)) as Record<string, unknown>;
        const content = String(body.content ?? body.msg ?? body.text ?? '').trim();
        const sender = String(body.from ?? body.sender ?? 'SMS');
        if (!content) return this.sendJson(res, 400, { error: 'content is required' });

        const result = this.enqueueNormalized({
          sourceType: 'sms',
          sourceId: String(body.device ?? 'phone-sms'),
          title: `短信来自 ${sender}`,
          content,
          sender,
          occurredAt: typeof body.time === 'string' ? body.time : undefined,
        });
        this.sendJson(res, result.inserted ? 201 : 200, {
          ok: true,
          duplicate: !result.inserted,
          eventId: result.id,
        });
        return;
      }

      // === Authenticated OneBot v11 Adapter (NapCatQQ / LLOneBot) ===
      if (req.method === 'POST' && pathname === '/api/v1/ingest/onebot') {
        if (!this.isAuthorized(req)) return this.sendJson(res, 401, { error: 'Unauthorized' });
        const body = (await this.readJsonBody(req)) as Record<string, unknown>;
        if (body.post_type !== 'message') {
          return this.sendJson(res, 200, { ok: true, ignored: true });
        }
        const rawMsg = String(body.raw_message ?? body.message ?? '').trim();
        const senderObj = body.sender as Record<string, unknown> | undefined;
        const senderName = String(senderObj?.card || senderObj?.nickname || body.user_id || 'QQ');
        const groupId = body.group_id ? `QQ群:${String(body.group_id)}` : 'QQ私聊';

        const result = this.enqueueNormalized({
          sourceType: 'im_bridge',
          sourceId: 'onebot-qq',
          externalId: body.message_id ? String(body.message_id) : undefined,
          title: `[${groupId}] ${senderName}`,
          content: rawMsg,
          sender: senderName,
          rawMeta: { group_id: body.group_id, user_id: body.user_id },
        });
        this.sendJson(res, result.inserted ? 201 : 200, {
          ok: true,
          duplicate: !result.inserted,
          eventId: result.id,
        });
        return;
      }

      this.sendJson(res, 404, { error: 'Not Found' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.sendJson(res, 400, { error: msg });
    }
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = null;
    log.info('HTTP Ingest Gateway stopped');
  }
}
