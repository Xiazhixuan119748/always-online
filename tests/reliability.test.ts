import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AgentDatabase } from '../src/db/index.js';
import { OutboxDispatcher } from '../src/runtime/outbox-dispatcher.js';
import type { ChannelAdapter, OutboundMessage, SendResult } from '../src/channels/types.js';

const NO_QUIET = { enabled: false, start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' };

function adapter(
  name: string,
  opts: { live?: boolean; failTimes?: number; messageId?: string } = {}
): ChannelAdapter & { sent: OutboundMessage[]; attempts: number } {
  let failures = opts.failTimes ?? 0;
  const a = {
    name,
    sent: [] as OutboundMessage[],
    attempts: 0,
    isLive: () => opts.live ?? true,
    async start() {},
    async stop() {},
    async send(message: OutboundMessage): Promise<void | SendResult> {
      a.attempts++;
      if (failures > 0 || failures === -1) {
        if (failures > 0) failures--;
        throw new Error(`${name} down`);
      }
      a.sent.push(message);
      return opts.messageId ? { messageId: opts.messageId } : undefined;
    },
  };
  return a;
}

describe('Outbox delivery retry', () => {
  let db: AgentDatabase | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('upgrades a database created BEFORE retry columns existed (production regression)', () => {
    const file = path.join(os.tmpdir(), `legacy-outbox-${Date.now()}-${Math.random()}.db`);
    // An old-schema database: outbox without retry_count / next_retry_at / platform_message_id
    const legacy = new DatabaseSync(file);
    legacy.exec(`
      CREATE TABLE outbox (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL DEFAULT 'feishu',
        chat_id TEXT,
        urgency TEXT NOT NULL CHECK (urgency IN ('immediate', 'batch')),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        card_meta TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      INSERT INTO outbox (id, urgency, title, body, created_at)
        VALUES ('old-1', 'immediate', '旧消息', '旧内容', '2026-12-01T00:00:00.000Z');
    `);
    legacy.close();

    try {
      db = new AgentDatabase(file);
      const pending = db.getPendingOutbox();
      assert.equal(pending.length, 1, 'old pending message is still deliverable');
      const r = db.markOutboxFailed('old-1', 'boom');
      assert.equal(r.action, 'retry');
      db.markOutboxSent('old-1', 'om_1');
      assert.equal(db.getOutboxById('old-1')?.platform_message_id, 'om_1');
    } finally {
      db?.close();
      db = undefined;
      fs.rmSync(file, { force: true });
    }
  });

  it('re-queues a failed send with exponential backoff instead of dropping it', () => {
    db = new AgentDatabase(':memory:');
    const id = db.enqueueOutbox({ urgency: 'immediate', title: 't', body: 'b' });
    const t0 = new Date('2026-12-17T10:00:00.000Z');

    const r1 = db.markOutboxFailed(id, 'boom', 5, t0);
    assert.equal(r1.action, 'retry');
    assert.equal(r1.attempts, 1);
    assert.equal(r1.nextRetryAt, new Date(t0.getTime() + 30_000).toISOString());
    assert.equal(db.getOutboxById(id)?.status, 'pending');

    // Not due yet -> hidden from the dispatcher
    assert.equal(db.getPendingOutbox(undefined, new Date(t0.getTime() + 10_000).toISOString()).length, 0);
    // Due -> visible again
    assert.equal(db.getPendingOutbox(undefined, new Date(t0.getTime() + 31_000).toISOString()).length, 1);

    const r2 = db.markOutboxFailed(id, 'boom', 5, t0);
    assert.equal(r2.nextRetryAt, new Date(t0.getTime() + 60_000).toISOString());
  });

  it('caps the backoff at 15 minutes and goes dead after max attempts', () => {
    db = new AgentDatabase(':memory:');
    const id = db.enqueueOutbox({ urgency: 'immediate', title: 't', body: 'b' });
    const t0 = new Date('2026-12-17T10:00:00.000Z');
    let last: ReturnType<AgentDatabase['markOutboxFailed']> | undefined;
    for (let i = 0; i < 4; i++) last = db.markOutboxFailed(id, 'boom', 10, t0);
    assert.equal(last?.action, 'retry');
    for (let i = 0; i < 4; i++) last = db.markOutboxFailed(id, 'boom', 10, t0);
    const delay = new Date(last!.nextRetryAt!).getTime() - t0.getTime();
    assert.ok(delay <= 15 * 60_000);

    const dead = db.markOutboxFailed(id, 'still down', 10, t0);
    const dead2 = db.markOutboxFailed(id, 'still down', 10, t0);
    assert.equal(dead2.action, 'dead');
    assert.equal(db.getOutboxById(id)?.status, 'failed');
    assert.equal(dead.attempts, 9);
  });

  it('dispatcher retries until the channel recovers, then marks sent once', async () => {
    db = new AgentDatabase(':memory:');
    const feishu = adapter('feishu', { failTimes: 2, messageId: 'om_123' });
    const id = db.enqueueOutbox({ urgency: 'immediate', title: 'hi', body: 'there' });
    const d = new OutboxDispatcher(db, new Map([['feishu', feishu]]), NO_QUIET);

    const t0 = new Date();
    assert.equal(await d.flush(t0), 0); // fails #1
    assert.equal(db.getOutboxById(id)?.status, 'pending');
    assert.equal(await d.flush(t0), 0); // backoff not elapsed: not even attempted
    assert.equal(feishu.attempts, 1);

    assert.equal(await d.flush(new Date(t0.getTime() + 31_000)), 0); // fails #2
    assert.equal(await d.flush(new Date(t0.getTime() + 31_000 + 61_000)), 1); // succeeds

    const row = db.getOutboxById(id)!;
    assert.equal(row.status, 'sent');
    assert.equal(row.platform_message_id, 'om_123');
    assert.equal(feishu.sent.length, 1);
  });
});

describe('When every retry on a channel fails', () => {
  let db: AgentDatabase | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  async function exhaust(d: OutboxDispatcher, rounds = 6) {
    let now = Date.now();
    for (let i = 0; i < rounds; i++) {
      await d.flush(new Date(now));
      now += 20 * 60_000; // jump past any backoff
    }
  }

  it('fails over to another LIVE channel so the user still gets the message', async () => {
    db = new AgentDatabase(':memory:');
    const feishu = adapter('feishu', { failTimes: -1 });
    const wechat = adapter('wechat', { live: true });
    const id = db.enqueueOutbox({
      channel: 'feishu',
      chatId: 'oc_feishu_chat',
      urgency: 'immediate',
      title: '🚨 取件码',
      body: '482913',
      cardMeta: { updateMessageId: 'om_old' },
    });
    const d = new OutboxDispatcher(
      db,
      new Map<string, ChannelAdapter>([
        ['feishu', feishu],
        ['wechat', wechat],
      ]),
      NO_QUIET
    );

    await exhaust(d);

    assert.equal(wechat.sent.length, 1, 'WeChat received the rerouted message');
    assert.equal(wechat.sent[0].chatId, undefined, 'channel-specific chat id is dropped');
    assert.equal(wechat.sent[0].cardMeta?.updateMessageId, undefined, 'feishu card id is dropped');
    assert.ok(wechat.sent[0].body.includes('482913'));
    assert.ok(wechat.sent[0].body.includes('已改由 wechat 补发'));

    const row = db.getOutboxById(id)!;
    assert.equal(row.channel, 'wechat');
    assert.equal(row.status, 'sent');
  });

  it('never fails over to an inert (not configured / not connected) channel', async () => {
    db = new AgentDatabase(':memory:');
    const feishu = adapter('feishu', { failTimes: -1 });
    const telegram = adapter('telegram', { live: false });
    const id = db.enqueueOutbox({ channel: 'feishu', urgency: 'immediate', title: 't', body: 'b' });
    const d = new OutboxDispatcher(
      db,
      new Map<string, ChannelAdapter>([
        ['feishu', feishu],
        ['telegram', telegram],
      ]),
      NO_QUIET
    );

    await exhaust(d);

    assert.equal(telegram.attempts, 0);
    const row = db.getOutboxById(id)!;
    assert.equal(row.status, 'failed');
    assert.equal(row.channel, 'feishu');
    assert.ok(row.error?.includes('feishu down'));
  });

  it('does not ping-pong: each channel is tried at most once, then it stays failed', async () => {
    db = new AgentDatabase(':memory:');
    const feishu = adapter('feishu', { failTimes: -1 });
    const wechat = adapter('wechat', { failTimes: -1 });
    const id = db.enqueueOutbox({ channel: 'feishu', urgency: 'immediate', title: 't', body: 'b' });
    const d = new OutboxDispatcher(
      db,
      new Map<string, ChannelAdapter>([
        ['feishu', feishu],
        ['wechat', wechat],
      ]),
      NO_QUIET
    );

    await exhaust(d, 20);

    assert.equal(feishu.attempts, 5);
    assert.equal(wechat.attempts, 5);
    assert.equal(db.getOutboxById(id)?.status, 'failed');
  });

  it('does not broadcast housekeeping cards (merged-ack patches)', async () => {
    db = new AgentDatabase(':memory:');
    const feishu = adapter('feishu', { failTimes: -1 });
    const wechat = adapter('wechat');
    db.enqueueOutbox({
      channel: 'feishu',
      urgency: 'immediate',
      title: 'merged',
      body: 'x',
      cardMeta: { kind: 'merge_ack', updateMessageId: 'om_1' },
    });
    const d = new OutboxDispatcher(
      db,
      new Map<string, ChannelAdapter>([
        ['feishu', feishu],
        ['wechat', wechat],
      ]),
      NO_QUIET
    );

    await exhaust(d);
    assert.equal(wechat.sent.length, 0);
  });
});

describe('IM replies map back to the conversation they answer', () => {
  let db: AgentDatabase | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function sentCard(channel: string, platformId: string, sessionId?: string, body = '内容') {
    const id = db!.enqueueOutbox({ channel, sessionId, urgency: 'immediate', title: '提醒', body });
    db!.markOutboxSent(id, platformId);
    return id;
  }

  it('finds the session of the exact message that was replied to', () => {
    db = new AgentDatabase(':memory:');
    const a = db.createAutoSession({ title: 'A', sourceKey: 'k', topicText: 'a' });
    sentCard('feishu', 'om_A', a.id);
    sentCard('feishu', 'om_main', undefined);

    assert.deepEqual(db.findReplySession({ channel: 'feishu', platformMessageIds: ['om_A'] }), {
      matched: true,
      sessionId: a.id,
    });
    // Replying to a main-chat message is a match, but it belongs to main (null)
    assert.deepEqual(db.findReplySession({ channel: 'feishu', platformMessageIds: ['om_main'] }), {
      matched: true,
      sessionId: null,
    });
    assert.equal(db.findReplySession({ channel: 'feishu', platformMessageIds: ['om_unknown'] }).matched, false);
  });

  it('is scoped per channel (ids from different platforms never collide)', () => {
    db = new AgentDatabase(':memory:');
    const a = db.createAutoSession({ title: 'A', sourceKey: 'k', topicText: 'a' });
    sentCard('telegram', '42', a.id);
    assert.equal(db.findReplySession({ channel: 'feishu', platformMessageIds: ['42'] }).matched, false);
    assert.equal(db.findReplySession({ channel: 'telegram', platformMessageIds: ['42'] }).matched, true);
  });

  it('falls back to the quoted text when the platform gives no message id (WeChat)', () => {
    db = new AgentDatabase(':memory:');
    const a = db.createAutoSession({ title: 'A', sourceKey: 'k', topicText: 'a' });
    sentCard('wechat', 'unused', a.id, 'PgBouncer 1.26.2 紧急安全更新，含 10 个 CVE，建议今天升级');

    const hit = db.findReplySessionByQuote({
      channel: 'wechat',
      quotedText: 'PgBouncer 1.26.2 紧急安全更新，含 10 个 CVE，建议今天升级',
    });
    assert.deepEqual(hit, { matched: true, sessionId: a.id });

    // Too short / unrelated quotes never match (no accidental routing)
    assert.equal(db.findReplySessionByQuote({ channel: 'wechat', quotedText: '好的' }).matched, false);
    assert.equal(
      db.findReplySessionByQuote({ channel: 'wechat', quotedText: '完全不相关的一段很长的引用文字内容' }).matched,
      false
    );
  });

  it('treats a deleted conversation as unknown', () => {
    db = new AgentDatabase(':memory:');
    const a = db.createAutoSession({ title: 'A', sourceKey: 'k', topicText: 'a' });
    assert.equal(db.sessionExists(a.id), true);
    db.deleteSession(a.id);
    assert.equal(db.sessionExists(a.id), false);
  });
});

describe('Consecutive messages are folded into one run', () => {
  let db: AgentDatabase | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function msg(n: number, chat = 'chatA', type: 'feishu_message' | 'telegram_message' = 'feishu_message') {
    return db!.enqueueEvent({
      idempotencyKey: `m:${type}:${chat}:${n}`,
      sourceType: type,
      sourceId: chat,
      title: `m${n}`,
      content: `message ${n}`,
    });
  }

  it('lists only the same chat\'s other pending messages and claims them atomically', () => {
    db = new AgentDatabase(':memory:');
    const first = msg(1);
    msg(2);
    msg(3);
    msg(4, 'chatB'); // other chat
    msg(5, 'chatA', 'telegram_message'); // other platform

    const primary = db.claimNextPendingEvent()!;
    assert.equal(primary.id, first.id);

    const siblings = db.listPendingChatSiblings(primary);
    assert.deepEqual(siblings.map((s) => s.title), ['m2', 'm3']);

    const claimed = db.claimEvents(siblings.map((s) => s.id));
    assert.equal(claimed.length, 2);
    // A second worker (or a later drain) cannot grab them again
    assert.equal(db.claimEvents(siblings.map((s) => s.id)).length, 0);
    assert.equal(db.listPendingChatSiblings(primary).length, 0);
  });

  it('excludes every folded message from the conversation history fed to the model', () => {
    db = new AgentDatabase(':memory:');
    const sess = db.createSession('s');
    const ids: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const e = db.enqueueEvent({
        idempotencyKey: `w:${i}`,
        sourceType: 'web_message',
        sourceId: 'web',
        title: `m${i}`,
        content: `message ${i}`,
        sessionId: sess.id,
      });
      db.markEventStatus(e.id!, 'done');
      ids.push(e.id!);
    }
    const all = db.getSessionRecentTurns(sess.id, 300).map((t) => t.content);
    assert.equal(all.length, 3);

    const without = db.getSessionRecentTurns(sess.id, 300, [ids[1], ids[2]]).map((t) => t.content);
    assert.deepEqual(without, ['message 1']);
  });

  it('hides merged-ack housekeeping cards from the model context', () => {
    db = new AgentDatabase(':memory:');
    const sess = db.createSession('s');
    db.enqueueOutbox({ sessionId: sess.id, urgency: 'immediate', title: '答复', body: '真正的回答' });
    db.enqueueOutbox({
      sessionId: sess.id,
      urgency: 'immediate',
      title: '✅ 已与同一轮消息合并处理',
      body: '> x',
      cardMeta: { kind: 'merge_ack', hidden: true, updateMessageId: 'om_1' },
    });
    const turns = db.getSessionRecentTurns(sess.id, 300).map((t) => t.content);
    assert.equal(turns.length, 1);
    assert.ok(turns[0].includes('真正的回答'));
  });
});
