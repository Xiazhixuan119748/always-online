import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DoomLoopGuard, resolveStepBudget } from '../src/core/step-budget.js';

describe('Claude-style step budgets & doom-loop guard', () => {
  it('assigns tiered step budgets by task profile', () => {
    assert.equal(resolveStepBudget({ sourceType: 'web_message' }).maxSteps, 10);
    assert.equal(resolveStepBudget({ sourceType: 'wechat_message' }).maxSteps, 10);
    assert.equal(resolveStepBudget({ isDigest: true }).maxSteps, 12);
    assert.equal(resolveStepBudget({ autonomousMode: true }).maxSteps, 18);
    assert.equal(resolveStepBudget({ sourceType: 'approved_tool_result' }).maxSteps, 18);
  });

  it('trips on 3 identical tool calls regardless of key order, ignores distinct args', () => {
    const guard = new DoomLoopGuard(3);
    assert.equal(guard.record('read_memory', { path: 'PROFILE.md', a: 1 }).tripped, false);
    assert.equal(guard.record('read_memory', { a: 1, path: 'PROFILE.md' }).tripped, false);
    assert.equal(guard.record('read_memory', { path: 'SOUL.md' }).tripped, false);
    const third = guard.record('read_memory', { path: 'PROFILE.md', a: 1 });
    assert.equal(third.tripped, true);
    assert.equal(third.count, 3);
  });
});
