import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentDatabase } from '../src/db/index.js';
import { MemoryStore } from '../src/core/memory.js';
import { SkillRegistry } from '../src/core/skills.js';
import { PermissionManager } from '../src/core/permissions.js';
import { TimerDaemon } from '../src/runtime/timer-daemon.js';
import { OutboxDispatcher, isWithinQuietHours } from '../src/runtime/outbox-dispatcher.js';
import type { ChannelAdapter, OutboundMessage } from '../src/channels/types.js';

describe('Anthropic Always-On Agent 5 Primitives', () => {
  let db: AgentDatabase | undefined;

  afterEach(() => {
    if (db) {
      db.close();
      db = undefined;
    }
  });

  it('1. Event Inbox supports idempotency, priority ordering, and crash recovery', () => {
    db = new AgentDatabase(':memory:');

    const first = db.enqueueEvent({
      idempotencyKey: 'rss:hn:123',
      sourceType: 'rss',
      sourceId: 'hn',
      title: 'Passive RSS item',
      content: 'Some content',
    });
    assert.equal(first.inserted, true);

    // Duplicate key should be ignored (0 Token dedup)
    const dup = db.enqueueEvent({
      idempotencyKey: 'rss:hn:123',
      sourceType: 'rss',
      sourceId: 'hn',
      title: 'Passive RSS item',
      content: 'Some content',
    });
    assert.equal(dup.inserted, false);

    // Interactive Feishu message should jump ahead of passive RSS item
    db.enqueueEvent({
      idempotencyKey: 'feishu:msg_1',
      sourceType: 'feishu_message',
      sourceId: 'chat_1',
      title: 'Hi',
      content: '帮我查一下今天的新闻',
    });

    const claimed = db.claimNextPendingEvent();
    assert.equal(claimed?.source_type, 'feishu_message');

    // Crash recovery resets 'processing' back to 'pending'
    const recovered = db.recoverStuckEvents();
    assert.equal(recovered, 1);
  });

  it('2. Timers fire due events into Event Inbox and disable one-shot timers', () => {
    db = new AgentDatabase(':memory:');
    let woken = 0;
    const daemon = new TimerDaemon(db, () => {
      woken++;
    });

    const pastIso = new Date(Date.now() - 5000).toISOString();
    db.upsertTimer({
      name: 'once-reminder',
      kind: 'once',
      fireAt: pastIso,
      payload: { instruction: 'Check express delivery' },
      createdBy: 'agent',
    });

    const fired = daemon.tick();
    assert.equal(fired, 1);
    assert.equal(woken, 1);

    const event = db.claimNextPendingEvent();
    assert.equal(event?.source_type, 'timer_fired');
    assert.equal(event?.title, 'once-reminder');

    // One-shot timer should now be disabled
    assert.equal(db.listTimers().length, 0);
  });

  it('3. Memory store reads/writes safely and prevents path traversal', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-mem-'));
    try {
      const mem = new MemoryStore(tmpDir);
      mem.writeFile('PROFILE.md', '# Profile\nLikes TypeScript', 'overwrite');
      mem.writeFile('TOPICS/express.md', '- SF123456', 'append');

      assert.match(mem.getCoreContext(), /Likes TypeScript/);
      assert.ok(mem.listFiles().includes('TOPICS/express.md'));
      assert.throws(() => mem.readFile('../../etc/passwd'), /Invalid memory path/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('4. Permissions defers high-stakes tool calls and notifies Outbox', () => {
    db = new AgentDatabase(':memory:');
    const perms = new PermissionManager(db);

    assert.equal(perms.getMode('read_memory'), 'auto');
    assert.equal(perms.getMode('execute_webhook_action'), 'defer');

    const { approvalId } = perms.requireDeferredApproval({
      runId: 'run-1',
      chatId: 'oc_123',
      toolName: 'execute_webhook_action',
      toolArgs: { targetUrl: 'https://example.com/hook' },
      reason: 'Send external trigger',
      contextSnapshot: { userPrompt: 'Trigger hook' },
    });

    const row = db.getApproval(approvalId);
    assert.equal(row?.status, 'pending');

    const outboxItems = db.getPendingOutbox('immediate');
    assert.equal(outboxItems.length, 1);
    assert.match(outboxItems[0].title, /需要审批/);

    assert.equal(db.resolveApproval(approvalId, 'approved'), true);
    assert.equal(db.getApproval(approvalId)?.status, 'approved');
  });

  it('5. Outbox respects Quiet Hours (blocks batch, allows immediate P0)', async () => {
    db = new AgentDatabase(':memory:');
    const sent: OutboundMessage[] = [];
    const mockChannel: ChannelAdapter = {
      name: 'feishu',
      async start() {},
      async stop() {},
      async send(msg) {
        sent.push(msg);
      },
    };

    const quietCfg = { enabled: true, start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' };
    // 2026-12-04T15:30:00Z == 23:30 Asia/Shanghai (inside quiet hours)
    const lateNight = new Date('2026-12-04T15:30:00.000Z');
    assert.equal(isWithinQuietHours(lateNight, quietCfg), true);

    db.enqueueOutbox({ urgency: 'batch', title: 'Normal RSS', body: 'Batch item' });
    db.enqueueOutbox({ urgency: 'immediate', title: '🚨 P0 Alert', body: 'Urgent item' });

    const dispatcher = new OutboxDispatcher(db, new Map([['feishu', mockChannel]]), quietCfg);
    const count = await dispatcher.flush(lateNight);
    assert.equal(count, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].title, '🚨 P0 Alert');

    // Next morning 09:00 Asia/Shanghai (01:00 UTC) -> batch item is delivered
    const morning = new Date('2026-12-05T01:00:00.000Z');
    assert.equal(isWithinQuietHours(morning, quietCfg), false);
    const count2 = await dispatcher.flush(morning);
    assert.equal(count2, 1);
    assert.equal(sent.length, 2);
  });

  it('6. SkillRegistry progressively loads SKILL.md metadata', () => {
    const skillsDir = path.resolve(process.cwd(), 'skills');
    const registry = new SkillRegistry(skillsDir);
    const names = registry.list().map((s) => s.name);
    assert.ok(names.includes('daily-digest'));
    assert.ok(names.includes('express-tracker'));
    assert.ok(registry.loadSkillContent('daily-digest')?.includes('每日简报合成规范'));
  });
});
