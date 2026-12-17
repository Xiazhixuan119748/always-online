import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { AgentDatabase } from '../src/db/index.js';
import { splitApprovalReason } from '../src/connectors/push/http-ingest.js';

describe('Approval trust window (opt-in, time-boxed, per conversation)', () => {
  let db: AgentDatabase | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  const t0 = new Date('2026-12-17T10:00:00.000Z');

  it('grants trust for run_shell and expires on schedule', () => {
    db = new AgentDatabase(':memory:');
    const g = db.grantApprovalTrust('sess-1', 'run_shell', 30, t0);
    assert.equal(g?.expiresAt, new Date(t0.getTime() + 30 * 60_000).toISOString());

    assert.ok(db.getActiveApprovalTrust('sess-1', 'run_shell', new Date(t0.getTime() + 29 * 60_000)));
    assert.equal(db.getActiveApprovalTrust('sess-1', 'run_shell', new Date(t0.getTime() + 31 * 60_000)), null);
  });

  it('is scoped to one conversation and one tool', () => {
    db = new AgentDatabase(':memory:');
    db.grantApprovalTrust('sess-1', 'run_shell', 30, t0);
    assert.equal(db.getActiveApprovalTrust('sess-2', 'run_shell', t0), null);
    assert.equal(db.getActiveApprovalTrust('main', 'run_shell', t0), null);
  });

  it('can NEVER be granted for tools with external side effects', () => {
    db = new AgentDatabase(':memory:');
    for (const tool of ['make_phone_call', 'run_cli', 'send_external_email', 'execute_webhook_action']) {
      assert.equal(db.grantApprovalTrust('sess-1', tool, 30, t0), null, tool);
      assert.equal(db.getActiveApprovalTrust('sess-1', tool, t0), null, tool);
    }
  });

  it('clamps the duration to 5..120 minutes', () => {
    db = new AgentDatabase(':memory:');
    assert.equal(
      db.grantApprovalTrust('a', 'run_shell', 100000, t0)?.expiresAt,
      new Date(t0.getTime() + 120 * 60_000).toISOString()
    );
    assert.equal(
      db.grantApprovalTrust('b', 'run_shell', 0.2, t0)?.expiresAt,
      new Date(t0.getTime() + 5 * 60_000).toISOString()
    );
  });

  it('re-granting extends (not stacks) and revoking takes effect immediately', () => {
    db = new AgentDatabase(':memory:');
    db.grantApprovalTrust('sess-1', 'run_shell', 30, t0);
    const later = new Date(t0.getTime() + 20 * 60_000);
    const g = db.grantApprovalTrust('sess-1', 'run_shell', 30, later);
    assert.equal(g?.expiresAt, new Date(later.getTime() + 30 * 60_000).toISOString());
    assert.equal(db.listActiveApprovalTrust(later).length, 1);

    assert.equal(db.revokeApprovalTrust('sess-1'), 1);
    assert.equal(db.getActiveApprovalTrust('sess-1', 'run_shell', later), null);
  });
});

describe('Approval audit trail and popup data', () => {
  let db: AgentDatabase | undefined;
  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it('records every command that ran without a popup, and never lists it as pending', () => {
    db = new AgentDatabase(':memory:');
    db.recordAutoApproval({
      runId: 'r1',
      toolName: 'run_shell',
      toolArgs: { command: 'cat a.txt' },
      reason: '\u8bfb\u53d6\u7b14\u8bb0',
      sessionId: 'main',
      via: 'safe-readonly',
    });
    db.recordAutoApproval({
      runId: 'r1',
      toolName: 'run_shell',
      toolArgs: { command: 'python3 x.py' },
      reason: '\u8dd1\u811a\u672c',
      sessionId: 's1',
      via: 'trust-window',
    });
    assert.equal(db.listPendingApprovals().length, 0, 'auto-approved items never trigger a popup');
    assert.equal(db.getLatestPendingApproval(), null, 'and never answer a stray "approve" message');

    const audit = db.listApprovals(10);
    assert.equal(audit.length, 2);
    assert.ok(audit.every((a) => a.status === 'auto_approved'));
    assert.ok(audit.some((a) => a.context_snapshot.includes('trust-window')));
  });

  it('lists only truly pending approvals, oldest first', () => {
    db = new AgentDatabase(':memory:');
    const a = db.createApproval({
      runId: 'r',
      toolName: 'run_shell',
      toolArgs: { command: 'python3 a.py' },
      reason: 'A',
      contextSnapshot: {},
    });
    const b = db.createApproval({
      runId: 'r',
      toolName: 'run_shell',
      toolArgs: { command: 'python3 b.py' },
      reason: 'B',
      contextSnapshot: {},
    });
    db.resolveApproval(a, 'approved');
    assert.deepEqual(
      db.listPendingApprovals().map((x) => x.id),
      [b]
    );
  });

  it('splits "purpose\uff08policy note\uff09" reasons for the popup', () => {
    assert.deepEqual(
      splitApprovalReason(
        '\u6293\u53d6 Gemini Titanium \u535a\u5ba2\u6b63\u6587\uff08\u901a\u7528 Shell/\u811a\u672c\u6267\u884c\u9700\u7528\u6237\u5ba1\u6279\u540e\u5728\u9694\u79bb\u5de5\u4f5c\u533a\u8fd0\u884c\uff09'
      ),
      {
        summary: '\u6293\u53d6 Gemini Titanium \u535a\u5ba2\u6b63\u6587',
        policyNote: '\u901a\u7528 Shell/\u811a\u672c\u6267\u884c\u9700\u7528\u6237\u5ba1\u6279\u540e\u5728\u9694\u79bb\u5de5\u4f5c\u533a\u8fd0\u884c',
      }
    );
    assert.deepEqual(splitApprovalReason('\u6ca1\u6709\u62ec\u53f7\u7684\u7406\u7531'), {
      summary: '\u6ca1\u6709\u62ec\u53f7\u7684\u7406\u7531',
      policyNote: '',
    });
  });
});
