import type { AgentDatabase } from '../db/index.js';
import { createLogger } from '../utils/logger.js';

const log = createLogger('voice-caller');

export interface OutboundCallRequest {
  phoneNumber: string; // E.164 format, e.g. +8613800138000
  calleeName: string;
  taskPrompt: string;
  firstSentence?: string;
}

export interface OutboundCallResult {
  provider: 'bland' | 'vapi';
  callId: string;
  status: string;
}

export function normalizeCnPhone(raw: string): string {
  const digits = raw.replace(/[\s\-()]/g, '');
  if (digits.startsWith('+')) return digits;
  if (/^1[3-9]\d{9}$/.test(digits)) return `+86${digits}`;
  if (/^0\d{2,3}\d{7,8}$/.test(digits)) return `+86${digits.slice(1)}`;
  return digits;
}

export function isVoiceConfigured(): boolean {
  return Boolean(process.env.BLAND_API_KEY?.trim() || process.env.VAPI_API_KEY?.trim());
}

/**
 * Initiates a real AI voice phone call via Bland AI or Vapi.
 * Automatically starts a background status poller so call transcripts & results
 * are delivered into `event_inbox` even when running on localhost without a public webhook URL.
 */
export async function placeRealVoiceCall(
  req: OutboundCallRequest,
  db: AgentDatabase,
  onEventEnqueued: () => void
): Promise<OutboundCallResult> {
  const phone = normalizeCnPhone(req.phoneNumber);
  const webhookBase = process.env.PUBLIC_WEBHOOK_BASE_URL?.trim();
  const webhookUrl = webhookBase ? `${webhookBase.replace(/\/$/, '')}/api/v1/ingest/voice-call` : undefined;

  const blandKey = process.env.BLAND_API_KEY?.trim();
  const vapiKey = process.env.VAPI_API_KEY?.trim();

  if (blandKey) {
    const res = await fetch('https://api.bland.ai/v1/calls', {
      method: 'POST',
      headers: {
        Authorization: blandKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        phone_number: phone,
        task: [
          `你正在代表用户给「${req.calleeName}」打电话。请用自然、礼貌、简洁的中文交流。`,
          `通话目标：${req.taskPrompt}`,
          '确认到关键结果（如是否预订成功、时间、人数、桌号/包间、对方称呼或拒绝原因）后礼貌道谢并结束通话。',
        ].join('\n'),
        first_sentence:
          req.firstSentence || `您好，请问是${req.calleeName}吗？我想帮朋友咨询并预订一下。`,
        language: 'zh',
        wait_for_greeting: true,
        record: true,
        max_duration: 3,
        ...(webhookUrl ? { webhook: webhookUrl } : {}),
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const data = (await res.json()) as { call_id?: string; status?: string; message?: string };
    if (!res.ok || !data.call_id) {
      throw new Error(`Bland AI 拨号失败: ${data.message || `HTTP ${res.status}`}`);
    }

    log.info('Bland AI call initiated', { callId: data.call_id, phone });
    startBlandResultPoller(data.call_id, blandKey, req, db, onEventEnqueued);
    return { provider: 'bland', callId: data.call_id, status: data.status || 'queued' };
  }

  if (vapiKey) {
    const phoneNumberId = process.env.VAPI_PHONE_NUMBER_ID?.trim();
    if (!phoneNumberId) {
      throw new Error('使用 Vapi 需要在 .env 中同时配置 VAPI_PHONE_NUMBER_ID');
    }
    const res = await fetch('https://api.vapi.ai/call/phone', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${vapiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        phoneNumberId,
        customer: { number: phone, name: req.calleeName },
        assistant: {
          firstMessage:
            req.firstSentence || `您好，请问是${req.calleeName}吗？我想帮朋友预订一下。`,
          model: {
            provider: 'openai',
            model: 'gpt-4o-mini',
            messages: [
              {
                role: 'system',
                content: `你正在代表用户给「${req.calleeName}」打电话，请用自然礼貌的中文完成以下任务：${req.taskPrompt}`,
              },
            ],
          },
          transcriber: { provider: 'deepgram', language: 'zh-CN' },
        },
      }),
      signal: AbortSignal.timeout(15_000),
    });

    const data = (await res.json()) as { id?: string; status?: string; message?: string };
    if (!res.ok || !data.id) {
      throw new Error(`Vapi 拨号失败: ${data.message || `HTTP ${res.status}`}`);
    }

    log.info('Vapi call initiated', { callId: data.id, phone });
    startVapiResultPoller(data.id, vapiKey, req, db, onEventEnqueued);
    return { provider: 'vapi', callId: data.id, status: data.status || 'queued' };
  }

  throw new Error('尚未配置外呼凭据，请在 .env 中填入 BLAND_API_KEY（推荐）或 VAPI_API_KEY');
}

function startBlandResultPoller(
  callId: string,
  apiKey: string,
  req: OutboundCallRequest,
  db: AgentDatabase,
  onEventEnqueued: () => void
) {
  let attempts = 0;
  const maxAttempts = 40; // ~5 minutes (every 8s)

  const timer = setInterval(async () => {
    attempts++;
    try {
      const res = await fetch(`https://api.bland.ai/v1/calls/${encodeURIComponent(callId)}`, {
        headers: { Authorization: apiKey },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        completed?: boolean;
        status?: string;
        call_length?: number;
        concatenated_transcript?: string;
        summary?: string;
        answered_by?: string;
      };

      const isDone =
        data.completed === true ||
        ['completed', 'failed', 'no-answer', 'busy', 'canceled'].includes(
          String(data.status || '').toLowerCase()
        );

      if (isDone || attempts >= maxAttempts) {
        clearInterval(timer);
        db.enqueueEvent({
          idempotencyKey: `voice-call:${callId}`,
          sourceType: 'custom',
          sourceId: 'voice-call',
          title: `📞 通话结束：${req.calleeName} (${data.status || 'completed'})`,
          content: [
            `被叫对象：${req.calleeName} (${req.phoneNumber})`,
            `通话目标：${req.taskPrompt}`,
            `通话状态：${data.status || 'completed'}，时长：${data.call_length ?? 0} 分钟`,
            data.summary ? `通话摘要：${data.summary}` : '',
            data.concatenated_transcript
              ? `完整对话转写：\n${data.concatenated_transcript.slice(0, 3000)}`
              : '（未获取到对话转写，可能未接通或对方挂断）',
          ]
            .filter(Boolean)
            .join('\n\n'),
          sender: 'AI 语音外呼',
          priority: 'P0',
        });
        onEventEnqueued();
        log.info('Bland AI call completed and enqueued to Event Inbox', { callId, status: data.status });
      }
    } catch (err) {
      log.debug('Bland poll error', { callId, error: String(err) });
      if (attempts >= maxAttempts) clearInterval(timer);
    }
  }, 8000);
}

function startVapiResultPoller(
  callId: string,
  apiKey: string,
  req: OutboundCallRequest,
  db: AgentDatabase,
  onEventEnqueued: () => void
) {
  let attempts = 0;
  const maxAttempts = 40;

  const timer = setInterval(async () => {
    attempts++;
    try {
      const res = await fetch(`https://api.vapi.ai/call/${encodeURIComponent(callId)}`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return;
      const data = (await res.json()) as {
        status?: string;
        endedReason?: string;
        transcript?: string;
        summary?: string;
      };

      if (data.status === 'ended' || attempts >= maxAttempts) {
        clearInterval(timer);
        db.enqueueEvent({
          idempotencyKey: `voice-call:${callId}`,
          sourceType: 'custom',
          sourceId: 'voice-call',
          title: `📞 通话结束：${req.calleeName} (${data.endedReason || data.status || 'ended'})`,
          content: [
            `被叫对象：${req.calleeName} (${req.phoneNumber})`,
            `通话目标：${req.taskPrompt}`,
            `结束原因：${data.endedReason || data.status || 'ended'}`,
            data.summary ? `通话摘要：${data.summary}` : '',
            data.transcript
              ? `完整对话转写：\n${data.transcript.slice(0, 3000)}`
              : '（未获取到对话转写）',
          ]
            .filter(Boolean)
            .join('\n\n'),
          sender: 'AI 语音外呼',
          priority: 'P0',
        });
        onEventEnqueued();
        log.info('Vapi call completed and enqueued to Event Inbox', { callId });
      }
    } catch {
      if (attempts >= maxAttempts) clearInterval(timer);
    }
  }, 8000);
}
