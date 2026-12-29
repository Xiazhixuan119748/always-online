import path from 'node:path';
import { loadConfig } from './config/index.js';
import { AgentDatabase } from './db/index.js';
import { loadRuntimeSettings, syncSettingsToEnv } from './core/settings.js';
import { ModelRouter } from './core/llm.js';
import { MemoryStore } from './core/memory.js';
import { SkillRegistry } from './core/skills.js';
import { PermissionManager } from './core/permissions.js';
import { AgentHarness } from './core/harness.js';
import { InboxWorker } from './runtime/inbox-worker.js';
import { TimerDaemon } from './runtime/timer-daemon.js';
import { OutboxDispatcher } from './runtime/outbox-dispatcher.js';
import { FeishuChannel } from './channels/feishu.js';
import { TelegramChannel } from './channels/telegram.js';
import { WechatClawBotChannel } from './channels/wechat-clawbot.js';
import type { ChannelAdapter } from './channels/types.js';
import { HttpIngestServer } from './connectors/push/http-ingest.js';
import { PullConnectorScheduler } from './connectors/pull/scheduler.js';
import { McpManager } from './mcp/client.js';
import { isXhsConnected } from './auth/xhs-login.js';
import { createLogger } from './utils/logger.js';

const log = createLogger('main');

async function main() {
  const config = loadConfig();
  const dbPath = path.join(config.env.DATA_DIR, 'agent.db');
  const db = new AgentDatabase(dbPath);
  syncSettingsToEnv(loadRuntimeSettings(db));

  const router = new ModelRouter(config.env);
  const memory = new MemoryStore(config.env.MEMORY_DIR);
  const skills = new SkillRegistry(config.env.SKILLS_DIR);
  const permissions = new PermissionManager(db);
  const mcp = new McpManager();

  await mcp.connectAll(config.sources.mcpServers);
  if (isXhsConnected()) {
    void mcp.connectSingle({
      name: 'xiaohongshu',
      command: 'npx',
      args: ['-y', 'rednote-mcp'],
    });
  }

  let wakeInbox = () => {};

  const harness = new AgentHarness(
    db,
    router,
    memory,
    skills,
    permissions,
    mcp,
    config.env.FEISHU_DEFAULT_CHAT_ID,
    () => wakeInbox()
  );

  const inboxWorker = new InboxWorker(db, harness);
  wakeInbox = () => inboxWorker.notify();

  const feishu = new FeishuChannel(
    {
      appId: config.env.FEISHU_APP_ID,
      appSecret: config.env.FEISHU_APP_SECRET,
      defaultChatId: config.env.FEISHU_DEFAULT_CHAT_ID,
    },
    db,
    wakeInbox
  );

  const telegram = new TelegramChannel(
    {
      botToken: config.env.TELEGRAM_BOT_TOKEN,
      defaultChatId: config.env.TELEGRAM_CHAT_ID,
    },
    db,
    wakeInbox
  );

  const wechat = new WechatClawBotChannel(db, wakeInbox);

  // Channels that are actually configured/connected. Drives broadcasts, default routing and failover:
  // a registered-but-unconfigured channel must never be treated as a place a message can be delivered.
  const liveChannels = (): string[] => {
    const active: string[] = [];
    if (wechat.isConnected()) active.push('wechat');
    if (feishu.isEnabled()) active.push('feishu');
    if (telegram.isEnabled()) active.push('telegram');
    return active;
  };
  permissions.setChannelResolver(liveChannels);
  db.setLiveChannelResolver(liveChannels);

  const channels = new Map<string, ChannelAdapter>([
    ['feishu', feishu],
    ['telegram', telegram],
    ['wechat', wechat],
  ]);
  const outboxDispatcher = new OutboxDispatcher(db, channels, config.sources.quietHours);

  const timerDaemon = new TimerDaemon(db, wakeInbox);
  timerDaemon.registerSystemDigests(config.sources);

  const pullScheduler = new PullConnectorScheduler(config, db, wakeInbox);

  const httpIngest = new HttpIngestServer(
    {
      host: config.env.INGEST_HOST,
      port: config.env.INGEST_PORT,
      token: config.env.INGEST_TOKEN,
      llmConfigured: router.isConfigured(),
      smartModel: router.getModelName('smart'),
    },
    db,
    memory,
    skills,
    wakeInbox,
    wechat,
    router,
    harness,
    pullScheduler,
    mcp
  );

  // Start all components
  await httpIngest.start();
  await feishu.start();
  await telegram.start();
  await wechat.start();
  inboxWorker.start();
  timerDaemon.start();
  outboxDispatcher.start();
  pullScheduler.start();

  log.info('Always-On Personal Agent is live (sleeping until woken by events)', {
    dashboardUrl: `http://127.0.0.1:${config.env.INGEST_PORT}/`,
    provider: config.env.LLM_PROVIDER,
    llmConfigured: router.isConfigured(),
    feishuEnabled: feishu.isEnabled(),
    telegramEnabled: telegram.isEnabled(),
    skillsLoaded: skills.list().map((s) => s.name),
  });

  const shutdown = async (signal: string) => {
    log.info(`Received ${signal}, shutting down gracefully...`);
    pullScheduler.stop();
    timerDaemon.stop();
    inboxWorker.stop();
    outboxDispatcher.stop();
    await httpIngest.stop();
    await feishu.stop();
    await telegram.stop();
    await wechat.stop();
    await mcp.closeAll();
    db.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  log.error('Fatal startup error', { error: err instanceof Error ? err.stack : String(err) });
  process.exit(1);
});
