import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractExpressInfo } from '../src/connectors/pull/express.js';
import { extractReadableEmailBody } from '../src/connectors/pull/imap.js';
import { parseIcsEvents } from '../src/connectors/pull/caldav.js';
import { AgentDatabase } from '../src/db/index.js';
import { MemoryStore } from '../src/core/memory.js';
import { SkillRegistry } from '../src/core/skills.js';
import { HttpIngestServer } from '../src/connectors/push/http-ingest.js';

describe('Connectors, Express Extractor, CalDAV Parser & Web/Ingest APIs', () => {
  let server: HttpIngestServer | undefined;
  let db: AgentDatabase | undefined;
  let tmpDir: string | undefined;

  afterEach(async () => {
    if (server) {
      await server.stop();
      server = undefined;
    }
    if (db) {
      db.close();
      db = undefined;
    }
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = undefined;
    }
  });

  it('extracts Chinese express tracking numbers and pickup codes from SMS text', () => {
    const info = extractExpressInfo(
      '【菜鸟驿站】您的顺丰包裹 SF1234567890123 和京东快件 JDVA0011223344 已到东门驿站，凭取件码 8-2-1043 领取。'
    );
    assert.equal(info.pickupCode, '8-2-1043');
    assert.equal(info.trackingNumbers.length, 2);
    assert.deepEqual(info.trackingNumbers[0], { carrier: '顺丰', number: 'SF1234567890123' });
    assert.deepEqual(info.trackingNumbers[1], { carrier: '京东', number: 'JDVA0011223344' });
  });

  it('extracts readable plain text from raw MIME/HTML email source', () => {
    const raw = [
      'From: billing@example.com',
      'Subject: 账单提醒',
      'Content-Type: text/html; charset=utf-8',
      '',
      '<html><body><style>.x{color:red}</style><p>您好，您的验证码是 <b>482910</b>。</p></body></html>',
    ].join('\r\n');
    const clean = extractReadableEmailBody(raw);
    assert.match(clean, /482910/);
    assert.ok(!clean.includes('<html>'));
    assert.ok(!clean.includes('color:red'));
  });

  it('parses RFC 5545 ICS calendar events accurately', () => {
    const sampleIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:evt-001@example.com',
      'DTSTART:20261205T090000Z',
      'SUMMARY:产品评审会',
      'LOCATION:3楼会议室',
      'DESCRIPTION:讨论个人Agent架构',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const events = parseIcsEvents(sampleIcs);
    assert.equal(events.length, 1);
    assert.equal(events[0].uid, 'evt-001@example.com');
    assert.equal(events[0].summary, '产品评审会');
    assert.equal(events[0].location, '3楼会议室');
    assert.equal(events[0].startTime.toISOString(), '2026-12-05T09:00:00.000Z');
  });

  it('serves Web Dashboard, /api/v1/state, /api/v1/ingest/sms, and /api/v1/ingest/onebot', async () => {
    db = new AgentDatabase(':memory:');
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-web-'));
    const memory = new MemoryStore(tmpDir);
    memory.writeFile('PROFILE.md', '# Test Profile', 'overwrite');
    const skills = new SkillRegistry(path.resolve(process.cwd(), 'skills'));

    const port = 13789;
    let woken = 0;
    server = new HttpIngestServer(
      { host: '127.0.0.1', port, token: 'secret-token', llmConfigured: false },
      db,
      memory,
      skills,
      () => {
        woken++;
      }
    );
    await server.start();

    // 1. User UI at / and Admin Architecture Dashboard at /admin
    const userRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(userRes.status, 200);
    const userHtml = await userRes.text();
    assert.match(userHtml, /Personal Agent/);

    const adminRes = await fetch(`http://127.0.0.1:${port}/admin`);
    assert.equal(adminRes.status, 200);
    const adminHtml = await adminRes.text();
    assert.match(adminHtml, /Always-On Personal Agent/);

    // 2. Unauthorized ingest is rejected
    const unauth = await fetch(`http://127.0.0.1:${port}/api/v1/ingest/sms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: '95338', content: 'test' }),
    });
    assert.equal(unauth.status, 401);

    // 3. SMS ingest automatically extracts & stores express tracking number
    const smsRes = await fetch(`http://127.0.0.1:${port}/api/v1/ingest/sms`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: '95338',
        content: '顺丰快件 SF7788990011223 已到达驿站，取件码 3-1-9988',
      }),
    });
    assert.equal(smsRes.status, 201);
    assert.equal(db.listPackages().length, 1);
    assert.equal(db.listPackages()[0].pickup_code, '3-1-9988');

    // 4. OneBot v11 QQ message ingest
    const qqRes = await fetch(`http://127.0.0.1:${port}/api/v1/ingest/onebot`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer secret-token',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        post_type: 'message',
        message_id: 9001,
        group_id: 123456,
        sender: { nickname: 'Alice' },
        raw_message: '发现一个好用的 MCP Server',
      }),
    });
    assert.equal(qqRes.status, 201);
    assert.equal(woken, 2);

    // 5. State snapshot reflects everything
    const stateRes = await fetch(`http://127.0.0.1:${port}/api/v1/state`);
    const state = (await stateRes.json()) as { inbox: unknown[]; packages: unknown[] };
    assert.equal(state.inbox.length, 2);
    assert.equal(state.packages.length, 1);
  });
});
