import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AgentDatabase } from '../src/db/index.js';
import { cleanSessionTitle, extractTopicTokens, isTopicRelated } from '../src/utils/relatedness.js';

describe('Topic relatedness heuristic (0 Token)', () => {
  it('treats two posts about the same subject as related', () => {
    const a = 'OpenAI releases new GPT agent framework with tool calling and MCP support';
    const b = 'Hands-on with the OpenAI agent framework: MCP tool calling explained';
    assert.equal(isTopicRelated(a, b), true);
  });

  it('treats unrelated topics as unrelated', () => {
    const a = 'OpenAI releases new GPT agent framework with tool calling and MCP support';
    const b = 'Redis 官方披露严重安全漏洞，影响 7.x 版本并给出修复补丁';
    assert.equal(isTopicRelated(a, b), false);
  });

  it('matches Chinese text through shared bigrams', () => {
    const a = '快递取件码提醒：顺丰快递已到驿站，请凭取件码 482913 取件';
    const b = '您的顺丰快递仍在驿站，取件码 482913，请尽快取件';
    assert.equal(isTopicRelated(a, b), true);
  });

  it('ignores stop words and short noise', () => {
    assert.equal(extractTopicTokens('the and for with').size, 0);
  });

  it('cleans emoji prefixes and bracketed tags from session titles and caps the length', () => {
    assert.equal(cleanSessionTitle('🚨 [P0] 服务器宕机告警'), '服务器宕机告警');
    assert.equal(cleanSessionTitle('【测试】顺丰快递已到驿站'), '顺丰快递已到驿站');
    assert.equal(cleanSessionTitle('🚨 [P0] 【紧急】 Redis 漏洞'), 'Redis 漏洞');
    assert.equal(cleanSessionTitle('💡 主动提醒：' + 'x'.repeat(40)).length, 24);
    assert.equal(cleanSessionTitle('🔥🔥', '兜底标题'), '兜底标题');
  });
});

describe('Auto conversations for proactive events', () => {
  let db: AgentDatabase | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('opens a new auto session for an unrelated event and joins a related one', () => {
    db = new AgentDatabase(':memory:');
    const first = db.createAutoSession({
      title: 'OpenAI agent framework',
      sourceKey: 'rss:hn',
      topicText: 'OpenAI releases new GPT agent framework with tool calling and MCP support',
    });

    const related = db.findRelatedAutoSession({
      sourceKey: 'rss:other',
      text: 'Hands-on with the OpenAI agent framework: MCP tool calling explained',
    });
    assert.equal(related, first.id);

    const unrelated = db.findRelatedAutoSession({
      sourceKey: 'email:inbox',
      text: '本周六下午三点与导师讨论毕业论文开题报告',
    });
    assert.equal(unrelated, null);
  });

  it('does NOT lump unrelated items from the same feed into one conversation (regression)', () => {
    db = new AgentDatabase(':memory:');
    const first = db.createAutoSession({
      title: 'PgBouncer 1.26.2 fixes',
      sourceKey: 'rss:hn-frontpage',
      topicText: 'PgBouncer 1.26.2 fixes 10 CVEs including login with the password bypass',
    });
    const other = db.findRelatedAutoSession({
      sourceKey: 'rss:hn-frontpage',
      text: 'Tell HN: Canada just passed privacy-destroying Bill C-22, communications surveillance',
    });
    assert.equal(other, null);
    assert.notEqual(other, first.id);
  });

  it('merges same-source repeats only when burst merging is explicitly enabled (digests)', () => {
    db = new AgentDatabase(':memory:');
    const s = db.createAutoSession({ title: '早间简报', sourceKey: 'digest:早间简报', topicText: '简报' });
    assert.equal(db.findRelatedAutoSession({ sourceKey: 'digest:早间简报', text: 'zzz' }), null);
    assert.equal(
      db.findRelatedAutoSession({ sourceKey: 'digest:早间简报', text: 'zzz', burstMs: 600000 }),
      s.id
    );
  });

  it('does not match sessions older than the window', () => {
    db = new AgentDatabase(':memory:');
    db.createAutoSession({
      title: 'OpenAI agent framework',
      sourceKey: 'rss:hn',
      topicText: 'OpenAI agent framework tool calling MCP support',
    });
    const none = db.findRelatedAutoSession({
      sourceKey: 'rss:hn',
      text: 'OpenAI agent framework tool calling MCP support',
      windowMs: -1,
    });
    assert.equal(none, null);
  });

  it('discards an auto session that never produced a message, keeps one that did', () => {
    db = new AgentDatabase(':memory:');
    const silent = db.createAutoSession({ title: 'Silent', sourceKey: 'rss:a', topicText: 'silent' });
    assert.equal(db.discardAutoSessionIfUnused(silent.id), true);
    assert.equal(db.listSessions().length, 0);

    const noisy = db.createAutoSession({ title: 'Noisy', sourceKey: 'rss:b', topicText: 'noisy' });
    db.enqueueOutbox({ sessionId: noisy.id, urgency: 'immediate', title: '提醒', body: '内容' });
    assert.equal(db.discardAutoSessionIfUnused(noisy.id), false);
    assert.equal(db.listSessions().length, 1);
    assert.equal(db.listSessions()[0].origin, 'auto');
  });

  it('never discards a user-created session', () => {
    db = new AgentDatabase(':memory:');
    const s = db.createSession('我的对话');
    assert.equal(db.discardAutoSessionIfUnused(s.id), false);
  });
});

describe('Clear conversation', () => {
  let db: AgentDatabase | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  function seedChat(sessionId?: string) {
    const ev = db!.enqueueEvent({
      idempotencyKey: `web:${Math.random()}`,
      sourceType: 'web_message',
      sourceId: 'web',
      title: 'user msg',
      content: '你好',
      sessionId,
    });
    db!.markEventStatus(ev.id!, 'done');
    db!.enqueueOutbox({ sessionId, urgency: 'immediate', title: '🤖 Personal Agent', body: '你好呀' });
  }

  it('clears one session without touching others or the main chat', () => {
    db = new AgentDatabase(':memory:');
    const a = db.createSession('A');
    const b = db.createSession('B');
    seedChat(a.id);
    seedChat(b.id);
    seedChat(undefined);

    const res = db.clearSessionMessages(a.id);
    assert.equal(res.outboxDeleted, 1);
    assert.equal(res.eventsDeleted, 1);

    const outbox = db.listRecentOutbox(50);
    assert.equal(outbox.filter((o) => o.session_id === a.id).length, 0);
    assert.equal(outbox.filter((o) => o.session_id === b.id).length, 1);
    assert.equal(outbox.filter((o) => !o.session_id).length, 1);
  });

  it('clears the main chat but keeps Watchdog cards and non-chat inbox events (RSS dedupe keys)', () => {
    db = new AgentDatabase(':memory:');
    seedChat(undefined);
    db.enqueueOutbox({ urgency: 'immediate', title: '⚠️ Watchdog 告警', body: 'rss down' });
    const rss = db.enqueueEvent({
      idempotencyKey: 'rss:hn:keep',
      sourceType: 'rss',
      sourceId: 'hn',
      title: 'item',
      content: 'c',
    });
    db.markEventStatus(rss.id!, 'done');

    db.clearSessionMessages('main');

    const outbox = db.listRecentOutbox(50);
    assert.equal(outbox.length, 1);
    assert.ok(outbox[0].title.includes('Watchdog'));
    // Re-ingesting the same RSS item must still be deduplicated
    const again = db.enqueueEvent({
      idempotencyKey: 'rss:hn:keep',
      sourceType: 'rss',
      sourceId: 'hn',
      title: 'item',
      content: 'c',
    });
    assert.equal(again.inserted, false);
  });

  it('keeps approval cards that are still waiting for a decision', () => {
    db = new AgentDatabase(':memory:');
    const approvalId = db.createApproval({
      runId: 'run-1',
      toolName: 'run_shell',
      toolArgs: { command: 'ls' },
      reason: 'test',
      contextSnapshot: {},
    });
    db.enqueueOutbox({
      urgency: 'immediate',
      title: '需要审批：run_shell',
      body: 'x',
      cardMeta: { kind: 'approval', approvalId },
    });
    seedChat(undefined);

    db.clearSessionMessages('main');

    const left = db.listRecentOutbox(50);
    assert.equal(left.length, 1);
    assert.ok(left[0].title.includes('需要审批'));
  });
});
