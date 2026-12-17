import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AgentDatabase } from '../src/db/index.js';
import { OutboxDispatcher } from '../src/runtime/outbox-dispatcher.js';
import { classifyModelError } from '../src/core/model-health.js';
import type { ChannelAdapter, OutboundMessage } from '../src/channels/types.js';

const NO_QUIET = { enabled: false, start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' };

function adapter(name: string, opts: { live?: boolean; fail?: boolean } = {}) {
  const a = {
    name,
    sent: [] as OutboundMessage[],
    attempts: 0,
    isLive: () => opts.live ?? true,
    async start() {},
    async stop() {},
    async send(m: OutboundMessage) {
      a.attempts++;
      if (opts.fail) throw new Error(`${name} down`);
      a.sent.push(m);
    },
  };
  return a;
}

const visible = (rows: { card_meta: string | null }[]) => rows.filter((r) => !r.card_meta?.includes('"hidden":true'));

describe('Broadcast to every live channel', () => {
  let db: AgentDatabase | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('fans one message out to all live channels, showing a single copy in the app', () => {
    db = new AgentDatabase(':memory:');
    db.setLiveChannelResolver(() => ['wechat', 'feishu', 'telegram']);
    db.enqueueOutbox({ broadcast: true, urgency: 'immediate', title: '🚨 取件码', body: '482913' });

    const rows = db.listRecentOutbox(10);
    assert.deepEqual(rows.map((r) => r.channel).sort(), ['feishu', 'telegram', 'wechat']);
    assert.equal(visible(rows).length, 1, 'web chat must not show three copies');
    assert.ok(rows.every((r) => r.card_meta?.includes('"broadcast":true')));
    assert.equal(rows.filter((r) => r.card_meta?.includes('mirrorOf')).length, 2);
  });

  it('with no live channel it is in-app only, not sent into the void', () => {
    db = new AgentDatabase(':memory:');
    db.setLiveChannelResolver(() => []);
    db.enqueueOutbox({ broadcast: true, urgency: 'immediate', title: 't', body: 'b' });
    const rows = db.listRecentOutbox(10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].channel, 'web');
  });

  it('a message that names no channel goes to a LIVE one, never the unconfigured default', () => {
    db = new AgentDatabase(':memory:');
    db.setLiveChannelResolver(() => ['wechat']);
    db.enqueueOutbox({ urgency: 'immediate', title: 't', body: 'b', chatId: 'oc_FEISHU_CHAT' });
    const [row] = db.listRecentOutbox(1);
    assert.equal(row.channel, 'wechat');
    assert.equal(row.chat_id, null, "a Feishu chat id must never be handed to WeChat");
  });

  it('keeps a chat id only for the channel it belongs to', () => {
    db = new AgentDatabase(':memory:');
    db.setLiveChannelResolver(() => ['feishu', 'wechat']);
    db.enqueueOutbox({
      broadcast: true,
      chatId: 'oc_abc',
      chatIdChannel: 'feishu',
      urgency: 'immediate',
      title: 't',
      body: 'b',
    });
    const rows = db.listRecentOutbox(10);
    assert.equal(rows.find((r) => r.channel === 'feishu')?.chat_id, 'oc_abc');
    assert.equal(rows.find((r) => r.channel === 'wechat')?.chat_id, null);
  });

  it('mirror copies are invisible to the chat history context but are cleared with the conversation', () => {
    db = new AgentDatabase(':memory:');
    db.setLiveChannelResolver(() => ['wechat', 'feishu']);
    const s = db.createSession('s');
    db.enqueueOutbox({ broadcast: true, sessionId: s.id, urgency: 'immediate', title: '提醒', body: '只出现一次' });

    assert.equal(db.getSessionRecentTurns(s.id, 50).length, 1);
    assert.equal(db.clearSessionMessages(s.id).outboxDeleted, 2);
    assert.equal(db.listRecentOutbox(10).length, 0);
  });

  it('keeps the old default (feishu) when no resolver is configured, so legacy callers are unchanged', () => {
    db = new AgentDatabase(':memory:');
    db.enqueueOutbox({ urgency: 'immediate', title: 't', body: 'b' });
    assert.equal(db.listRecentOutbox(1)[0].channel, 'feishu');
  });
});

describe('Dispatcher with broadcast and inert channels', () => {
  let db: AgentDatabase | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('delivers each copy to its own channel; web rows need no push', async () => {
    db = new AgentDatabase(':memory:');
    const wechat = adapter('wechat');
    const feishu = adapter('feishu');
    db.setLiveChannelResolver(() => ['wechat', 'feishu']);
    db.enqueueOutbox({ broadcast: true, urgency: 'immediate', title: 'hi', body: 'all' });
    db.enqueueOutbox({ channel: 'web', urgency: 'immediate', title: 'inapp', body: 'x' });

    const d = new OutboxDispatcher(db, new Map<string, ChannelAdapter>([['wechat', wechat], ['feishu', feishu]]), NO_QUIET);
    await d.flush(new Date());

    assert.equal(wechat.sent.length, 1);
    assert.equal(feishu.sent.length, 1);
    assert.equal(wechat.sent.length + feishu.sent.length, 2, 'web row is not pushed anywhere');
    assert.ok(db.listRecentOutbox(10).every((r) => r.status === 'sent'));
  });

  it('a broadcast copy to a channel that is down does NOT fail over (others already got it)', async () => {
    db = new AgentDatabase(':memory:');
    const wechat = adapter('wechat');
    const feishu = adapter('feishu', { fail: true });
    const telegram = adapter('telegram');
    db.setLiveChannelResolver(() => ['wechat', 'feishu', 'telegram']);
    db.enqueueOutbox({ broadcast: true, urgency: 'immediate', title: 't', body: 'b' });

    const d = new OutboxDispatcher(
      db,
      new Map<string, ChannelAdapter>([['wechat', wechat], ['feishu', feishu], ['telegram', telegram]]),
      NO_QUIET
    );
    let now = Date.now();
    for (let i = 0; i < 8; i++) {
      await d.flush(new Date(now));
      now += 20 * 60_000;
    }

    assert.equal(wechat.sent.length, 1, 'no duplicate on wechat');
    assert.equal(telegram.sent.length, 1, 'no duplicate on telegram');
    assert.equal(feishu.attempts, 5);
    assert.equal(db.listRecentOutbox(10).filter((r) => r.channel === 'feishu')[0].status, 'failed');
  });

  it('a message addressed to an unconfigured channel is redirected to a live one, not printed to the console', async () => {
    db = new AgentDatabase(':memory:');
    const feishu = adapter('feishu', { live: false });
    const wechat = adapter('wechat');
    db.enqueueOutbox({ channel: 'feishu', urgency: 'immediate', title: 'legacy', body: 'x' });

    const d = new OutboxDispatcher(db, new Map<string, ChannelAdapter>([['feishu', feishu], ['wechat', wechat]]), NO_QUIET);
    await d.flush(new Date());
    await d.flush(new Date());

    assert.equal(feishu.attempts, 0, 'never "sends" into an inert shell');
    assert.equal(wechat.sent.length, 1);
  });

  it('with nothing live it is simply in-app; it is not retried forever', async () => {
    db = new AgentDatabase(':memory:');
    const feishu = adapter('feishu', { live: false });
    const id = db.enqueueOutbox({ channel: 'feishu', urgency: 'immediate', title: 't', body: 'b' });
    const d = new OutboxDispatcher(db, new Map<string, ChannelAdapter>([['feishu', feishu]]), NO_QUIET);
    await d.flush(new Date());
    assert.equal(db.getOutboxById(id)?.status, 'sent');
    assert.equal(feishu.attempts, 0);
  });
});

describe('Model errors: classify, then alert once per outage', () => {
  it('recognises quota / auth / rate-limit / upstream / timeout', () => {
    assert.equal(classifyModelError(new Error('Free quota exhausted. To continue accessing the model...')).kind, 'quota');
    assert.equal(classifyModelError(Object.assign(new Error('Incorrect API key provided'), { statusCode: 401 })).kind, 'auth');
    assert.equal(classifyModelError(Object.assign(new Error('Too Many Requests'), { statusCode: 429 })).kind, 'rate_limit');
    assert.equal(classifyModelError(Object.assign(new Error('Bad Gateway'), { statusCode: 502 })).kind, 'upstream');
    assert.equal(classifyModelError(new Error('fetch failed: ETIMEDOUT')).kind, 'timeout');
  });

  it('unwraps AI SDK retry errors to the real cause', () => {
    const wrapped = Object.assign(new Error('Failed after 3 attempts'), {
      lastError: Object.assign(new Error('insufficient balance'), { statusCode: 402 }),
    });
    assert.equal(classifyModelError(wrapped).kind, 'quota');
  });

  it('NEVER treats a tool failure as a model outage (the fetch_url timeout we saw in production)', () => {
    assert.equal(
      classifyModelError(new Error('Error executing tool fetch_url: The operation was aborted due to timeout')).kind,
      'other'
    );
    assert.equal(classifyModelError(Object.assign(new Error('boom'), { name: 'AI_ToolExecutionError' })).kind, 'other');
    assert.equal(classifyModelError(new Error('Cannot read properties of undefined')).kind, 'other');
  });
});

describe('Alert throttling and recovery', () => {
  let db: AgentDatabase | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });
  const t0 = new Date('2026-12-17T10:00:00.000Z');
  const min = (n: number) => new Date(t0.getTime() + n * 60_000);

  it('sends the first alert, suppresses repeats inside the cooldown, counts them, then re-alerts', () => {
    db = new AgentDatabase(':memory:');
    const hour = 60 * 60_000;
    assert.deepEqual(db.throttleAlert('k', hour, t0), { send: true, suppressedSinceLast: 0 });
    for (let i = 1; i <= 24; i++) assert.equal(db.throttleAlert('k', hour, min(i)).send, false);
    const again = db.throttleAlert('k', hour, min(61));
    assert.equal(again.send, true);
    assert.equal(again.suppressedSinceLast, 24, '25 failing events became 1 alert + a count');
  });

  it('different outages are throttled independently', () => {
    db = new AgentDatabase(':memory:');
    assert.equal(db.throttleAlert('model:a:quota', 3_600_000, t0).send, true);
    assert.equal(db.throttleAlert('model:b:quota', 3_600_000, t0).send, true);
    assert.equal(db.throttleAlert('model:a:auth', 3_600_000, t0).send, true);
  });

  it('only reports recovery if an incident was actually open', () => {
    db = new AgentDatabase(':memory:');
    assert.equal(db.closeIncident('incident:model:x'), false, 'healthy model: no spurious "recovered"');
    db.openIncident('incident:model:x', 'quota');
    assert.equal(db.closeIncident('incident:model:x'), true);
    assert.equal(db.closeIncident('incident:model:x'), false, 'recovery is announced once');
  });
});
