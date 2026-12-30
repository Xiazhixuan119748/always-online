import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isTopicRelated } from '../utils/relatedness.js';

export type EventSourceType =
  | 'feishu_message'
  | 'wechat_message'
  | 'telegram_message'
  | 'web_message'
  | 'approval_callback'
  | 'timer_fired'
  | 'rss'
  | 'github'
  | 'email'
  | 'sms'
  | 'calendar'
  | 'express'
  | 'im_bridge'
  | 'custom';

export type EventPriority = 'P0' | 'P1' | 'P2';
export type EventStatus = 'pending' | 'processing' | 'triaged' | 'done' | 'failed' | 'dead_letter';

export interface InboxEvent {
  id: string;
  idempotency_key: string;
  source_type: EventSourceType;
  source_id: string;
  title: string;
  content: string;
  sender: string | null;
  url: string | null;
  raw_meta: string | null;
  session_id?: string | null;
  occurred_at: string;
  priority: EventPriority | null;
  score: number | null;
  triage_reason: string | null;
  status: EventStatus;
  retry_count?: number;
  next_retry_at?: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface NewInboxEvent {
  idempotencyKey: string;
  sourceType: EventSourceType;
  sourceId: string;
  title: string;
  content: string;
  sender?: string;
  url?: string;
  rawMeta?: Record<string, unknown>;
  sessionId?: string;
  occurredAt?: string;
  priority?: EventPriority;
}

export interface TimerRow {
  id: string;
  name: string;
  kind: 'cron' | 'once';
  cron_expr: string | null;
  fire_at: string;
  payload: string;
  enabled: number;
  created_by: 'system' | 'agent';
  last_fired_at: string | null;
  created_at: string;
}

export interface PendingApprovalRow {
  id: string;
  run_id: string;
  chat_id: string | null;
  tool_name: string;
  tool_args: string;
  reason: string;
  context_snapshot: string;
  status: 'pending' | 'approved' | 'rejected' | 'expired';
  created_at: string;
  resolved_at: string | null;
}

export interface OutboxRow {
  id: string;
  channel: string;
  chat_id: string | null;
  urgency: 'immediate' | 'batch';
  title: string;
  body: string;
  card_meta: string | null;
  session_id?: string | null;
  status: 'pending' | 'sent' | 'failed';
  error: string | null;
  retry_count?: number;
  next_retry_at?: string | null;
  platform_message_id?: string | null;
  created_at: string;
  sent_at: string | null;
}

export interface ConnectorHealthRow {
  connector_id: string;
  consecutive_failures: number;
  last_success_at: string | null;
  last_error: string | null;
  updated_at: string;
}

export interface SessionSummaryNode {
  id: string;
  session_id: string;
  level: 1 | 2;
  content: string;
  start_at: string | null;
  end_at: string | null;
  turn_count: number;
  archived: number;
  created_at: string;
}

/**
 * Persistent SQLite store implementing Anthropic's 5 Always-On Agent primitives:
 * 1. event_inbox        (durable, idempotent ingress queue)
 * 2. timers             (cron + agent self-set wakeups)
 * 3. pending_approvals  (deferred tool calls — suspend & sleep until approved)
 * 4. outbox             (throttled / batched / quiet-hours-aware egress)
 * 5. runs + health      (observability, token ledger, watchdog)
 */
export class AgentDatabase {
  public readonly db: DatabaseSync;

  constructor(dbPath: string) {
    const dir = path.dirname(dbPath);
    if (dbPath !== ':memory:' && !fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS event_inbox (
        id TEXT PRIMARY KEY,
        idempotency_key TEXT NOT NULL UNIQUE,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        sender TEXT,
        url TEXT,
        raw_meta TEXT,
        occurred_at TEXT NOT NULL,
        priority TEXT,
        score INTEGER,
        triage_reason TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        retry_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_status ON event_inbox(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_inbox_source ON event_inbox(source_type, status);

      CREATE TABLE IF NOT EXISTS timers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL CHECK (kind IN ('cron', 'once')),
        cron_expr TEXT,
        fire_at TEXT NOT NULL,
        payload TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_by TEXT NOT NULL DEFAULT 'system',
        last_fired_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_timers_due ON timers(enabled, fire_at);

      CREATE TABLE IF NOT EXISTS pending_approvals (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        chat_id TEXT,
        tool_name TEXT NOT NULL,
        tool_args TEXT NOT NULL,
        reason TEXT NOT NULL,
        context_snapshot TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON pending_approvals(status);

      -- Alert de-duplication + open-incident tracking (model outages etc.)
      CREATE TABLE IF NOT EXISTS alert_state (
        key TEXT PRIMARY KEY,
        last_sent_at TEXT,
        suppressed INTEGER NOT NULL DEFAULT 0,
        incident_open INTEGER NOT NULL DEFAULT 0,
        detail TEXT
      );

      -- Time-boxed "trust this conversation" grants. Opt-in by the user, per conversation + tool, expiring.
      CREATE TABLE IF NOT EXISTS approval_trust (
        session_key TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        granted_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (session_key, tool_name)
      );

      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY,
        channel TEXT NOT NULL DEFAULT 'feishu',
        chat_id TEXT,
        urgency TEXT NOT NULL CHECK (urgency IN ('immediate', 'batch')),
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        card_meta TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        retry_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, urgency, created_at);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        trigger_event_id TEXT,
        trigger_type TEXT NOT NULL,
        model TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        summary TEXT,
        started_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE TABLE IF NOT EXISTS connector_health (
        connector_id TEXT PRIMARY KEY,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_success_at TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tracked_packages (
        tracking_number TEXT PRIMARY KEY,
        carrier TEXT NOT NULL,
        pickup_code TEXT,
        last_status TEXT NOT NULL,
        source_event_id TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS oauth_tokens (
        provider TEXT PRIMARY KEY,
        access_token TEXT NOT NULL,
        refresh_token TEXT,
        expires_at TEXT,
        scope TEXT,
        account_label TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS connector_configs (
        id TEXT PRIMARY KEY,
        config_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'connected',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS feedback (
        id TEXT PRIMARY KEY,
        outbox_id TEXT NOT NULL,
        rating TEXT NOT NULL CHECK (rating IN ('up', 'down')),
        note TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_feedback_outbox ON feedback(outbox_id);

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        summary TEXT,
        summarized_until_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

      CREATE TABLE IF NOT EXISTS session_summaries (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        level INTEGER NOT NULL CHECK (level IN (1, 2)),
        content TEXT NOT NULL,
        start_at TEXT,
        end_at TEXT,
        turn_count INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_session_summaries_sess
        ON session_summaries(session_id, level, archived, created_at);
    `);

    // Safe additive migrations for existing databases
    try {
      this.db.exec(`ALTER TABLE event_inbox ADD COLUMN session_id TEXT;`);
    } catch {
      // column already exists
    }
    try {
      this.db.exec(`ALTER TABLE outbox ADD COLUMN session_id TEXT;`);
    } catch {
      // column already exists
    }
    try {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN summary TEXT;`);
    } catch {
      // column already exists
    }
    try {
      this.db.exec(`ALTER TABLE sessions ADD COLUMN summarized_until_at TEXT;`);
    } catch {
      // column already exists
    }
    for (const col of [
      `ALTER TABLE sessions ADD COLUMN origin TEXT NOT NULL DEFAULT 'user';`,
      `ALTER TABLE sessions ADD COLUMN source_key TEXT;`,
      `ALTER TABLE sessions ADD COLUMN topic_text TEXT;`,
      `ALTER TABLE outbox ADD COLUMN platform_message_id TEXT;`,
      // Present in the CREATE TABLE above but missing from databases created before retries existed
      `ALTER TABLE outbox ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE outbox ADD COLUMN next_retry_at TEXT;`,
      `CREATE INDEX IF NOT EXISTS idx_outbox_platform_msg ON outbox(channel, platform_message_id);`,
    ]) {
      try {
        this.db.exec(col);
      } catch {
        // column already exists
      }
    }
    try {
      this.db.exec(`ALTER TABLE event_inbox ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;`);
    } catch {
      // column already exists
    }
    try {
      this.db.exec(`ALTER TABLE event_inbox ADD COLUMN next_retry_at TEXT;`);
    } catch {
      // column already exists
    }
  }

  /**
   * Idempotently enqueue an event into event_inbox.
   * Returns { inserted: true, id } if new, or { inserted: false, id: null } if duplicate.
   */
  enqueueEvent(event: NewInboxEvent): { inserted: boolean; id: string | null } {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO event_inbox (
        id, idempotency_key, source_type, source_id, title, content,
        sender, url, raw_meta, session_id, occurred_at, priority, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)
    `);
    const res = stmt.run(
      id,
      event.idempotencyKey,
      event.sourceType,
      event.sourceId,
      event.title,
      event.content,
      event.sender ?? null,
      event.url ?? null,
      event.rawMeta ? JSON.stringify(event.rawMeta) : null,
      event.sessionId ?? null,
      event.occurredAt ?? now,
      event.priority ?? null,
      now,
      now
    );
    return { inserted: Number(res.changes) > 0, id: Number(res.changes) > 0 ? id : null };
  }

  /**
   * Claim the next pending event with interactive priority first (feishu_message / approval_callback),
   * then timer_fired, then passive ingestion events. Respects exponential backoff `next_retry_at`.
   */
  claimNextPendingEvent(nowIso = new Date().toISOString()): InboxEvent | null {
    const row = this.db
      .prepare(
        `
      SELECT * FROM event_inbox
      WHERE status = 'pending'
        AND (next_retry_at IS NULL OR next_retry_at <= ?)
      ORDER BY
        CASE source_type
          WHEN 'feishu_message' THEN 1
          WHEN 'wechat_message' THEN 1
          WHEN 'telegram_message' THEN 1
          WHEN 'web_message' THEN 1
          WHEN 'approval_callback' THEN 1
          WHEN 'timer_fired' THEN 2
          ELSE 3
        END ASC,
        created_at ASC
      LIMIT 1
    `
      )
      .get(nowIso) as InboxEvent | undefined;

    if (!row) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE event_inbox SET status = 'processing', updated_at = ? WHERE id = ?`)
      .run(now, row.id);
    return { ...row, status: 'processing', updated_at: now };
  }

  updateEventTriage(
    id: string,
    priority: EventPriority,
    score: number,
    reason: string,
    status: EventStatus = 'triaged'
  ) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE event_inbox
         SET priority = ?, score = ?, triage_reason = ?, status = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(priority, score, reason, status, now, id);
  }

  markEventStatus(id: string, status: EventStatus, error?: string) {
    const now = new Date().toISOString();
    this.db
      .prepare(`UPDATE event_inbox SET status = ?, error = ?, updated_at = ? WHERE id = ?`)
      .run(status, error ?? null, now, id);
  }

  /**
   * Level-3 reliability: schedule exponential-backoff retry (up to maxRetries),
   * or move permanently failing events into Dead-Letter Queue (`dead_letter`).
   */
  scheduleEventRetryOrDlq(
    id: string,
    error: string,
    maxRetries = 3,
    baseBackoffMs = 30_000
  ): { action: 'retry' | 'dlq'; retryCount: number; nextRetryAt: string | null } {
    const row = this.db
      .prepare(`SELECT retry_count FROM event_inbox WHERE id = ?`)
      .get(id) as { retry_count?: number } | undefined;
    const nextRetryCount = (row?.retry_count ?? 0) + 1;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    if (nextRetryCount <= maxRetries) {
      const delayMs = baseBackoffMs * Math.pow(2, nextRetryCount - 1);
      const nextRetryAt = new Date(nowMs + delayMs).toISOString();
      this.db
        .prepare(
          `UPDATE event_inbox
           SET status = 'pending', retry_count = ?, next_retry_at = ?, error = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextRetryCount, nextRetryAt, error, nowIso, id);
      return { action: 'retry', retryCount: nextRetryCount, nextRetryAt };
    }

    this.db
      .prepare(
        `UPDATE event_inbox
         SET status = 'dead_letter', retry_count = ?, next_retry_at = NULL, error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextRetryCount, error, nowIso, id);
    return { action: 'dlq', retryCount: nextRetryCount, nextRetryAt: null };
  }

  listDeadLetterEvents(limit = 30): InboxEvent[] {
    return this.db
      .prepare(
        `SELECT * FROM event_inbox WHERE status = 'dead_letter' ORDER BY updated_at DESC LIMIT ?`
      )
      .all(limit) as unknown as InboxEvent[];
  }

  getDeadLetterCount(): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) as cnt FROM event_inbox WHERE status = 'dead_letter'`)
      .get() as { cnt: number };
    return row.cnt;
  }

  /** Recover events stuck in 'processing' after an unclean crash */
  recoverStuckEvents(): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(`UPDATE event_inbox SET status = 'pending', updated_at = ? WHERE status = 'processing'`)
      .run(now);
    return Number(res.changes);
  }

  /**
   * Coalesce any additional queued `pending` interactive messages from the same channel/session
   * into the current lead event (marks coalesced child events as 'done').
   */
  claimQueuedInteractiveMessages(
    sourceType: EventSourceType,
    sessionId?: string | null
  ): InboxEvent[] {
    const rows = (
      sessionId
        ? this.db
            .prepare(
              `SELECT * FROM event_inbox
               WHERE status = 'pending' AND source_type = ? AND session_id = ?
               ORDER BY created_at ASC`
            )
            .all(sourceType, sessionId)
        : this.db
            .prepare(
              `SELECT * FROM event_inbox
               WHERE status = 'pending' AND source_type = ? AND session_id IS NULL
               ORDER BY created_at ASC`
            )
            .all(sourceType)
    ) as unknown as InboxEvent[];

    if (rows.length === 0) return [];
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE event_inbox SET status = 'done', triage_reason = 'coalesced', updated_at = ? WHERE id = ?`
    );
    for (const r of rows) {
      stmt.run(now, r.id);
    }
    return rows;
  }

  /** Peek the latest pending interactive interrupt command (for AbortController preemption). */
  hasPendingInterruptCommand(): boolean {
    const row = this.db
      .prepare(
        `SELECT content FROM event_inbox
         WHERE status = 'pending'
           AND source_type IN ('feishu_message', 'wechat_message', 'telegram_message', 'web_message')
         ORDER BY created_at DESC LIMIT 1`
      )
      .get() as { content: string } | undefined;
    if (!row) return false;
    return /^(?:\/stop|停|停止|算了|取消|别查了|不用了)$/i.test(row.content.trim());
  }

  getDigestCandidates(limit = 30): InboxEvent[] {
    return this.db
      .prepare(
        `SELECT * FROM event_inbox
         WHERE status = 'triaged' AND priority IN ('P0', 'P1')
         ORDER BY CASE priority WHEN 'P0' THEN 1 ELSE 2 END, score DESC, created_at DESC
         LIMIT ?`
      )
      .all(limit) as unknown as InboxEvent[];
  }

  getRecentEvents(limit = 15): InboxEvent[] {
    return this.db
      .prepare(
        `SELECT * FROM event_inbox
         WHERE source_type NOT IN ('feishu_message', 'wechat_message', 'telegram_message', 'web_message', 'approval_callback', 'timer_fired')
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(limit) as unknown as InboxEvent[];
  }

  listAllInboxEvents(limit = 50): InboxEvent[] {
    return this.db
      .prepare(`SELECT * FROM event_inbox ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as unknown as InboxEvent[];
  }

  listInboxEventsBySession(sessionId: string | null, limit = 120): InboxEvent[] {
    if (!sessionId || sessionId === 'main') {
      return this.db
        .prepare(
          `SELECT * FROM event_inbox
           WHERE session_id IS NULL OR session_id = '' OR session_id = 'main'
           ORDER BY created_at DESC LIMIT ?`
        )
        .all(limit) as unknown as InboxEvent[];
    }
    return this.db
      .prepare(`SELECT * FROM event_inbox WHERE session_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(sessionId, limit) as unknown as InboxEvent[];
  }

  listRecentOutbox(limit = 50): OutboxRow[] {
    return this.db
      .prepare(`SELECT * FROM outbox ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as unknown as OutboxRow[];
  }

  listOutboxBySession(sessionId: string | null, limit = 120): OutboxRow[] {
    if (!sessionId || sessionId === 'main') {
      return this.db
        .prepare(
          `SELECT * FROM outbox
           WHERE session_id IS NULL OR session_id = '' OR session_id = 'main'
           ORDER BY created_at DESC LIMIT ?`
        )
        .all(limit) as unknown as OutboxRow[];
    }
    return this.db
      .prepare(`SELECT * FROM outbox WHERE session_id = ? ORDER BY created_at DESC LIMIT ?`)
      .all(sessionId, limit) as unknown as OutboxRow[];
  }

  listApprovals(limit = 30): PendingApprovalRow[] {
    return this.db
      .prepare(`SELECT * FROM pending_approvals ORDER BY created_at DESC LIMIT ?`)
      .all(limit) as unknown as PendingApprovalRow[];
  }

  listConnectorHealth(): ConnectorHealthRow[] {
    return this.db
      .prepare(`SELECT * FROM connector_health ORDER BY updated_at DESC`)
      .all() as unknown as ConnectorHealthRow[];
  }

  deleteTimer(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM timers WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  upsertPackage(params: {
    trackingNumber: string;
    carrier: string;
    pickupCode?: string | null;
    lastStatus: string;
    sourceEventId?: string;
  }) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO tracked_packages (tracking_number, carrier, pickup_code, last_status, source_event_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(tracking_number) DO UPDATE SET
           pickup_code = COALESCE(excluded.pickup_code, tracked_packages.pickup_code),
           last_status = excluded.last_status,
           source_event_id = excluded.source_event_id,
           updated_at = excluded.updated_at`
      )
      .run(
        params.trackingNumber,
        params.carrier,
        params.pickupCode ?? null,
        params.lastStatus,
        params.sourceEventId ?? null,
        now
      );
  }

  listPackages(): Array<{
    tracking_number: string;
    carrier: string;
    pickup_code: string | null;
    last_status: string;
    updated_at: string;
  }> {
    return this.db
      .prepare(`SELECT * FROM tracked_packages ORDER BY updated_at DESC LIMIT 30`)
      .all() as Array<{
      tracking_number: string;
      carrier: string;
      pickup_code: string | null;
      last_status: string;
      updated_at: string;
    }>;
  }

  // === OAuth Tokens ===
  upsertOAuthToken(params: {
    provider: string;
    accessToken: string;
    refreshToken?: string | null;
    expiresAt?: string | null;
    scope?: string | null;
    accountLabel?: string | null;
  }) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO oauth_tokens (provider, access_token, refresh_token, expires_at, scope, account_label, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(provider) DO UPDATE SET
           access_token = excluded.access_token,
           refresh_token = COALESCE(excluded.refresh_token, oauth_tokens.refresh_token),
           expires_at = excluded.expires_at,
           scope = excluded.scope,
           account_label = COALESCE(excluded.account_label, oauth_tokens.account_label),
           updated_at = excluded.updated_at`
      )
      .run(
        params.provider,
        params.accessToken,
        params.refreshToken ?? null,
        params.expiresAt ?? null,
        params.scope ?? null,
        params.accountLabel ?? null,
        now
      );
  }

  listOAuthTokens(): Array<{
    provider: string;
    account_label: string | null;
    scope: string | null;
    expires_at: string | null;
    updated_at: string;
  }> {
    return this.db
      .prepare(`SELECT provider, account_label, scope, expires_at, updated_at FROM oauth_tokens`)
      .all() as Array<{
      provider: string;
      account_label: string | null;
      scope: string | null;
      expires_at: string | null;
      updated_at: string;
    }>;
  }

  deleteOAuthToken(provider: string): boolean {
    const res = this.db.prepare(`DELETE FROM oauth_tokens WHERE provider = ?`).run(provider);
    return Number(res.changes) > 0;
  }

  // === Unified Connector Store Configs ===
  upsertConnectorConfig(id: string, config: Record<string, unknown>) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO connector_configs (id, config_json, status, updated_at)
         VALUES (?, ?, 'connected', ?)
         ON CONFLICT(id) DO UPDATE SET
           config_json = excluded.config_json,
           status = 'connected',
           updated_at = excluded.updated_at`
      )
      .run(id, JSON.stringify(config), now);
  }

  listConnectorConfigs(): Array<{ id: string; config_json: string; status: string; updated_at: string }> {
    return this.db
      .prepare(`SELECT id, config_json, status, updated_at FROM connector_configs`)
      .all() as Array<{ id: string; config_json: string; status: string; updated_at: string }>;
  }

  deleteConnectorConfig(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM connector_configs WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  // === Online Eval Feedback (👍 / 👎) ===
  recordFeedback(outboxId: string, rating: 'up' | 'down', note?: string): string {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(`DELETE FROM feedback WHERE outbox_id = ?`)
      .run(outboxId);
    this.db
      .prepare(
        `INSERT INTO feedback (id, outbox_id, rating, note, created_at) VALUES (?, ?, ?, ?, ?)`
      )
      .run(id, outboxId, rating, note ?? null, now);
    return id;
  }

  listFeedbackMap(): Map<string, 'up' | 'down'> {
    const rows = this.db
      .prepare(`SELECT outbox_id, rating FROM feedback`)
      .all() as Array<{ outbox_id: string; rating: 'up' | 'down' }>;
    return new Map(rows.map((r) => [r.outbox_id, r.rating]));
  }

  getFeedbackStats(): { up: number; down: number; total: number; satisfactionRate: number } {
    const row = this.db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN rating = 'up' THEN 1 ELSE 0 END), 0) as up,
           COALESCE(SUM(CASE WHEN rating = 'down' THEN 1 ELSE 0 END), 0) as down,
           COUNT(*) as total
         FROM feedback`
      )
      .get() as { up: number; down: number; total: number };
    return {
      ...row,
      satisfactionRate: row.total > 0 ? Math.round((row.up / row.total) * 100) : 100,
    };
  }

  getOutboxById(id: string): OutboxRow | null {
    const row = this.db.prepare(`SELECT * FROM outbox WHERE id = ?`).get(id) as OutboxRow | undefined;
    return row ?? null;
  }

  // === Chat Sessions ===
  createSession(title = '新对话'): { id: string; title: string; created_at: string; updated_at: string } {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`)
      .run(id, title, now, now);
    return { id, title, created_at: now, updated_at: now };
  }

  listSessions(
    limit = 150
  ): Array<{ id: string; title: string; origin: string; created_at: string; updated_at: string }> {
    return this.db
      .prepare(
        `SELECT id, title, COALESCE(origin, 'user') AS origin, created_at, updated_at
         FROM sessions WHERE id <> 'main' ORDER BY updated_at DESC LIMIT ?`
      )
      .all(limit) as Array<{
      id: string;
      title: string;
      origin: string;
      created_at: string;
      updated_at: string;
    }>;
  }

  /** Create a conversation opened automatically by a proactive event (RSS / email / timer / digest ...). */
  createAutoSession(params: { title: string; sourceKey: string; topicText: string }): {
    id: string;
    title: string;
  } {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (id, title, origin, source_key, topic_text, created_at, updated_at)
         VALUES (?, ?, 'auto', ?, ?, ?, ?)`
      )
      .run(id, params.title, params.sourceKey, params.topicText.slice(0, 1500), now, now);
    return { id, title: params.title };
  }

  /**
   * Find a recent auto-created conversation this proactive event belongs to.
   * Related = enough distinctive keyword overlap. Independent items from one feed (e.g. 8 unrelated HN
   * posts) must NOT be lumped together, so same-source merging is opt-in (`burstMs`, used by digests).
   * Zero-Token: pure string heuristics, no LLM involved.
   */
  findRelatedAutoSession(params: {
    sourceKey: string;
    text: string;
    windowMs?: number;
    burstMs?: number;
  }): string | null {
    const now = Date.now();
    const windowMs = params.windowMs ?? 12 * 60 * 60 * 1000;
    const burstMs = params.burstMs ?? 0;
    const cutoff = new Date(now - windowMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT id, title, source_key, topic_text, updated_at FROM sessions
         WHERE origin = 'auto' AND updated_at > ? ORDER BY updated_at DESC LIMIT 8`
      )
      .all(cutoff) as Array<{
      id: string;
      title: string;
      source_key: string | null;
      topic_text: string | null;
      updated_at: string;
    }>;

    for (const row of rows) {
      const ageMs = now - new Date(row.updated_at).getTime();
      if (burstMs > 0 && row.source_key && row.source_key === params.sourceKey && ageMs <= burstMs) {
        return row.id;
      }
      if (isTopicRelated(params.text, `${row.title} ${row.topic_text ?? ''}`)) return row.id;
    }
    return null;
  }

  /** Remember more of what an auto conversation is about so later events can be matched against it. */
  appendSessionTopic(id: string, text: string) {
    const row = this.db.prepare(`SELECT topic_text FROM sessions WHERE id = ?`).get(id) as
      | { topic_text: string | null }
      | undefined;
    if (!row) return;
    const merged = `${row.topic_text ?? ''} ${text}`.trim().slice(-1500);
    this.db
      .prepare(`UPDATE sessions SET topic_text = ?, updated_at = ? WHERE id = ?`)
      .run(merged, new Date().toISOString(), id);
  }

  sessionExists(id: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM sessions WHERE id = ?`).get(id));
  }

  assignEventSession(eventId: string, sessionId: string) {
    this.db.prepare(`UPDATE event_inbox SET session_id = ? WHERE id = ?`).run(sessionId, eventId);
  }

  /**
   * An auto conversation is only worth keeping if the agent actually said something in it
   * (or is waiting on an approval that will). Silent event handling must not leave empty sessions.
   */
  discardAutoSessionIfUnused(sessionId: string): boolean {
    const row = this.db
      .prepare(`SELECT origin FROM sessions WHERE id = ?`)
      .get(sessionId) as { origin: string } | undefined;
    if (!row || row.origin !== 'auto') return false;

    const outbox = this.db
      .prepare(`SELECT COUNT(*) AS n FROM outbox WHERE session_id = ?`)
      .get(sessionId) as { n: number };
    if (outbox.n > 0) return false;

    const pending = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM pending_approvals
         WHERE status = 'pending' AND context_snapshot LIKE ?`
      )
      .get(`%"sessionId":"${sessionId}"%`) as { n: number };
    if (pending.n > 0) return false;

    this.db.prepare(`UPDATE event_inbox SET session_id = NULL WHERE session_id = ?`).run(sessionId);
    this.db.prepare(`DELETE FROM session_summaries WHERE session_id = ?`).run(sessionId);
    this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(sessionId);
    return true;
  }

  /**
   * Clear one conversation (`main` = session_id IS NULL).
   * Keeps: undelivered approval cards still awaiting a decision, system Watchdog cards, and
   * non-chat inbox events (their idempotency keys stop RSS items from being re-ingested).
   */
  clearSessionMessages(sessionId: string): { outboxDeleted: number; eventsDeleted: number } {
    const isMain = !sessionId || sessionId === 'main';
    const key = isMain ? 'main' : sessionId;

    const pendingApprovalIds = new Set(
      (
        this.db.prepare(`SELECT id FROM pending_approvals WHERE status = 'pending'`).all() as Array<{
          id: string;
        }>
      ).map((r) => r.id)
    );

    const outboxRows = (
      isMain
        ? this.db
            .prepare(`SELECT id, title, card_meta FROM outbox WHERE session_id IS NULL`)
            .all()
        : this.db.prepare(`SELECT id, title, card_meta FROM outbox WHERE session_id = ?`).all(key)
    ) as Array<{ id: string; title: string; card_meta: string | null }>;

    const deletableOutbox = outboxRows.filter((o) => {
      if (o.title.includes('Watchdog')) return false;
      if (o.card_meta) {
        try {
          const meta = JSON.parse(o.card_meta) as { approvalId?: string };
          if (meta.approvalId && pendingApprovalIds.has(meta.approvalId)) return false;
        } catch {
          // ignore malformed meta
        }
      }
      return true;
    });

    this.db.exec('BEGIN');
    try {
      const delFeedback = this.db.prepare(`DELETE FROM feedback WHERE outbox_id = ?`);
      const delOutbox = this.db.prepare(`DELETE FROM outbox WHERE id = ?`);
      for (const o of deletableOutbox) {
        delFeedback.run(o.id);
        delOutbox.run(o.id);
      }

      const chatTypes = `('web_message','feishu_message','wechat_message','telegram_message')`;
      const evRes = isMain
        ? this.db
            .prepare(
              `DELETE FROM event_inbox WHERE session_id IS NULL AND source_type IN ${chatTypes}
               AND status IN ('done','failed')`
            )
            .run()
        : this.db
            .prepare(
              `DELETE FROM event_inbox WHERE session_id = ? AND source_type IN ${chatTypes}
               AND status IN ('done','failed')`
            )
            .run(key);

      this.clearSessionSummaryNodes(key);
      this.updateSessionSummaryWithCursor(key, '', null);
      this.db.exec('COMMIT');
      return { outboxDeleted: deletableOutbox.length, eventsDeleted: Number(evRes.changes) };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  touchSession(id: string, firstMessageTitle?: string) {
    const now = new Date().toISOString();
    const existing = this.db
      .prepare(`SELECT title FROM sessions WHERE id = ?`)
      .get(id) as { title: string } | undefined;
    if (!existing) {
      const title = firstMessageTitle ? firstMessageTitle.slice(0, 24) : '新对话';
      this.db
        .prepare(`INSERT INTO sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`)
        .run(id, title, now, now);
      return;
    }
    if (existing.title === '新对话' && firstMessageTitle) {
      this.db
        .prepare(`UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?`)
        .run(firstMessageTitle.slice(0, 24), now, id);
    } else {
      this.db.prepare(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(now, id);
    }
  }

  deleteSession(id: string): boolean {
    const res = this.db.prepare(`DELETE FROM sessions WHERE id = ?`).run(id);
    return Number(res.changes) > 0;
  }

  /**
   * Auto session routing for external IM channels (Feishu / WeChat / Telegram):
   * - Supports explicit `/new` rotation (`forceNew: true`).
   * - Supports idle-timeout rotation (default 120 minutes) so morning/afternoon/evening
   *   unrelated topics don't pollute a single endless session.
   */
  resolveOrRotateChannelSession(
    channelKey: string,
    opts?: {
      idleMinutes?: number;
      forceNew?: boolean;
      titleHint?: string;
      nowMs?: number;
    }
  ): { sessionId: string; rotated: boolean; previousSessionId: string | null } {
    const configKey = `channel-session:${channelKey}`;
    const idleMinutes = opts?.idleMinutes ?? Number(process.env.SESSION_IDLE_SPLIT_MINUTES || 120);
    const nowMs = opts?.nowMs ?? Date.now();
    const existingCfg = this.listConnectorConfigs().find((c) => c.id === configKey);

    let currentSessionId: string | null = null;
    if (existingCfg) {
      try {
        const parsed = JSON.parse(existingCfg.config_json) as { sessionId?: string };
        currentSessionId = parsed.sessionId ?? null;
      } catch {
        currentSessionId = null;
      }
    }

    let shouldRotate = Boolean(opts?.forceNew) || !currentSessionId;
    if (!shouldRotate && currentSessionId) {
      const row = this.db
        .prepare(`SELECT updated_at FROM sessions WHERE id = ?`)
        .get(currentSessionId) as { updated_at: string } | undefined;
      if (!row) {
        shouldRotate = true;
      } else {
        const lastMs = Date.parse(row.updated_at);
        if (Number.isFinite(lastMs) && nowMs - lastMs >= idleMinutes * 60_000) {
          shouldRotate = true;
        }
      }
    }

    if (shouldRotate) {
      const title = opts?.titleHint ? opts.titleHint.slice(0, 24) : `${channelKey} 对话`;
      const created = this.createSession(title);
      this.upsertConnectorConfig(configKey, { sessionId: created.id });
      return {
        sessionId: created.id,
        rotated: true,
        previousSessionId: currentSessionId,
      };
    }

    this.touchSession(currentSessionId!, opts?.titleHint);
    return {
      sessionId: currentSessionId!,
      rotated: false,
      previousSessionId: null,
    };
  }

  getSessionSummary(id: string): string {
    return this.getSessionContextState(id).summary;
  }

  getSessionContextState(id: string): { summary: string; summarizedUntilAt: string | null } {
    const key = id || 'main';
    const row = this.db
      .prepare(`SELECT summary, summarized_until_at FROM sessions WHERE id = ?`)
      .get(key) as { summary: string | null; summarized_until_at: string | null } | undefined;
    return {
      summary: row?.summary ?? '',
      summarizedUntilAt: row?.summarized_until_at ?? null,
    };
  }

  updateSessionSummary(id: string, summary: string) {
    const key = id || 'main';
    const now = new Date().toISOString();
    const existing = this.db.prepare(`SELECT id FROM sessions WHERE id = ?`).get(key);
    if (!existing) {
      const title = key === 'main' ? '主对话' : '新对话';
      this.db
        .prepare(`INSERT INTO sessions (id, title, summary, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
        .run(key, title, summary, now, now);
    } else {
      this.db
        .prepare(`UPDATE sessions SET summary = ?, updated_at = ? WHERE id = ?`)
        .run(summary, now, key);
    }
  }

  updateSessionSummaryWithCursor(id: string, summary: string, summarizedUntilAt: string | null) {
    const key = id || 'main';
    const now = new Date().toISOString();
    const existing = this.db.prepare(`SELECT id FROM sessions WHERE id = ?`).get(key);
    if (!existing) {
      const title = key === 'main' ? '主对话' : '新对话';
      this.db
        .prepare(
          `INSERT INTO sessions (id, title, summary, summarized_until_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(key, title, summary, summarizedUntilAt, now, now);
    } else {
      this.db
        .prepare(
          `UPDATE sessions SET summary = ?, summarized_until_at = ?, updated_at = ? WHERE id = ?`
        )
        .run(summary, summarizedUntilAt, now, key);
    }
  }

  // === Hierarchical Session Summaries (L1 immutable chunks -> L2 stage rollups) ===
  insertSessionSummaryNode(params: {
    sessionId: string;
    level: 1 | 2;
    content: string;
    startAt?: string | null;
    endAt?: string | null;
    turnCount?: number;
  }): string {
    const key = params.sessionId || 'main';
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO session_summaries (
           id, session_id, level, content, start_at, end_at, turn_count, archived, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)`
      )
      .run(
        id,
        key,
        params.level,
        params.content.trim(),
        params.startAt ?? null,
        params.endAt ?? null,
        params.turnCount ?? 0,
        now
      );
    return id;
  }

  listActiveSessionSummaryNodes(sessionId: string): SessionSummaryNode[] {
    const key = sessionId || 'main';
    return this.db
      .prepare(
        `SELECT * FROM session_summaries
         WHERE session_id = ? AND archived = 0
         ORDER BY level DESC, created_at ASC`
      )
      .all(key) as unknown as SessionSummaryNode[];
  }

  listActiveL1SummaryNodes(sessionId: string): SessionSummaryNode[] {
    const key = sessionId || 'main';
    return this.db
      .prepare(
        `SELECT * FROM session_summaries
         WHERE session_id = ? AND level = 1 AND archived = 0
         ORDER BY created_at ASC`
      )
      .all(key) as unknown as SessionSummaryNode[];
  }

  archiveSessionSummaryNodes(ids: string[]) {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(`UPDATE session_summaries SET archived = 1 WHERE id = ?`);
    for (const id of ids) {
      stmt.run(id);
    }
  }

  clearSessionSummaryNodes(sessionId: string) {
    const key = sessionId || 'main';
    this.db.prepare(`DELETE FROM session_summaries WHERE session_id = ?`).run(key);
  }

  /**
   * Drill-down search across ALL L1/L2 summary nodes (including archived L1 chunks)
   * so fine-grained historical details remain recoverable even after L2 rollup.
   */
  searchSessionSummaryNodes(
    sessionId: string,
    query: string,
    limit = 5
  ): Array<{
    id: string;
    level: 1 | 2;
    archived: boolean;
    startAt: string | null;
    endAt: string | null;
    content: string;
    score: number;
  }> {
    const key = sessionId || 'main';
    const cleaned = query.trim().toLowerCase();
    if (!cleaned) return [];
    const terms = cleaned.split(/\s+/).filter(Boolean);
    const rows = this.db
      .prepare(
        `SELECT * FROM session_summaries WHERE session_id = ? ORDER BY created_at DESC`
      )
      .all(key) as unknown as SessionSummaryNode[];

    const hits: Array<{
      id: string;
      level: 1 | 2;
      archived: boolean;
      startAt: string | null;
      endAt: string | null;
      content: string;
      score: number;
    }> = [];

    for (const r of rows) {
      const lower = r.content.toLowerCase();
      let score = 0;
      if (lower.includes(cleaned)) score += 10;
      for (const t of terms) {
        if (lower.includes(t)) score += 3;
      }
      if (score > 0) {
        hits.push({
          id: r.id,
          level: r.level,
          archived: r.archived === 1,
          startAt: r.start_at,
          endAt: r.end_at,
          content: r.content,
          score,
        });
      }
    }
    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /**
   * Format active hierarchical summaries (L2 stage rollups first, then append-only L1 chunks)
   * for prompt injection. Preserves prefix immutability for Prompt Cache hits.
   */
  formatHierarchicalSummary(sessionId: string): string {
    const nodes = this.listActiveSessionSummaryNodes(sessionId);
    if (nodes.length === 0) {
      return this.getSessionSummary(sessionId);
    }
    const l2Nodes = nodes.filter((n) => n.level === 2);
    const l1Nodes = nodes.filter((n) => n.level === 1);
    const sections: string[] = [];
    if (l2Nodes.length > 0) {
      sections.push(
        '### 阶段总览（L2 元摘要）\n' +
          l2Nodes.map((n, i) => `**[L2-${i + 1}]** ${n.content}`).join('\n\n')
      );
    }
    if (l1Nodes.length > 0) {
      sections.push(
        '### 近期分块摘要（L1 不可变块）\n' +
          l1Nodes
            .map((n, i) => `**[L1-${i + 1} · ${n.turn_count || '?'}条]** ${n.content}`)
            .join('\n\n')
      );
    }
    return sections.join('\n\n');
  }

  /**
   * Fetch all uncompacted turns after `sessions.summarized_until_at` cursor (up to a high safety cap).
   * Prevents silent message drop before token-budget high-watermark compaction runs.
   */
  getSessionRecentTurns(
    sessionId?: string,
    limit = 300,
    excludeEventId?: string | string[]
  ): Array<{ role: 'user' | 'assistant'; content: string; createdAt: string }> {
    const excluded = new Set(
      (Array.isArray(excludeEventId) ? excludeEventId : excludeEventId ? [excludeEventId] : []).filter(
        Boolean
      )
    );
    const isMain = !sessionId || sessionId === 'main';
    const { summarizedUntilAt } = this.getSessionContextState(sessionId || 'main');

    const userRows = (
      isMain
        ? summarizedUntilAt
          ? this.db
              .prepare(
                `SELECT id, content, created_at FROM event_inbox
                 WHERE source_type IN ('web_message', 'feishu_message', 'wechat_message', 'telegram_message')
                   AND session_id IS NULL AND created_at > ?
                 ORDER BY created_at DESC LIMIT ?`
              )
              .all(summarizedUntilAt, limit)
          : this.db
              .prepare(
                `SELECT id, content, created_at FROM event_inbox
                 WHERE source_type IN ('web_message', 'feishu_message', 'wechat_message', 'telegram_message')
                   AND session_id IS NULL
                 ORDER BY created_at DESC LIMIT ?`
              )
              .all(limit)
        : summarizedUntilAt
          ? this.db
              .prepare(
                `SELECT id, content, created_at FROM event_inbox
                 WHERE source_type IN ('web_message', 'feishu_message', 'wechat_message', 'telegram_message')
                   AND session_id = ? AND created_at > ?
                 ORDER BY created_at DESC LIMIT ?`
              )
              .all(sessionId, summarizedUntilAt, limit)
          : this.db
              .prepare(
                `SELECT id, content, created_at FROM event_inbox
                 WHERE source_type IN ('web_message', 'feishu_message', 'wechat_message', 'telegram_message')
                   AND session_id = ?
                 ORDER BY created_at DESC LIMIT ?`
              )
              .all(sessionId, limit)
    ) as Array<{ id: string; content: string; created_at: string }>;

    const assistantRows = (
      isMain
        ? summarizedUntilAt
          ? this.db
              .prepare(
                `SELECT title, body, created_at FROM outbox
                 WHERE session_id IS NULL AND title NOT LIKE '%Watchdog%' AND (card_meta IS NULL OR card_meta NOT LIKE '%"hidden":true%') AND created_at > ?
                 ORDER BY created_at DESC LIMIT ?`
              )
              .all(summarizedUntilAt, limit)
          : this.db
              .prepare(
                `SELECT title, body, created_at FROM outbox
                 WHERE session_id IS NULL AND title NOT LIKE '%Watchdog%' AND (card_meta IS NULL OR card_meta NOT LIKE '%"hidden":true%')
                 ORDER BY created_at DESC LIMIT ?`
              )
              .all(limit)
        : summarizedUntilAt
          ? this.db
              .prepare(
                `SELECT title, body, created_at FROM outbox
                 WHERE session_id = ? AND title NOT LIKE '%Watchdog%' AND (card_meta IS NULL OR card_meta NOT LIKE '%"hidden":true%') AND created_at > ?
                 ORDER BY created_at DESC LIMIT ?`
              )
              .all(sessionId, summarizedUntilAt, limit)
          : this.db
              .prepare(
                `SELECT title, body, created_at FROM outbox
                 WHERE session_id = ? AND title NOT LIKE '%Watchdog%' AND (card_meta IS NULL OR card_meta NOT LIKE '%"hidden":true%')
                 ORDER BY created_at DESC LIMIT ?`
              )
              .all(sessionId, limit)
    ) as Array<{ title: string; body: string; created_at: string }>;

    const turns: Array<{ role: 'user' | 'assistant'; content: string; createdAt: string }> = [
      ...userRows
        .filter((r) => !excluded.has(r.id))
        .map((r) => ({ role: 'user' as const, content: r.content, createdAt: r.created_at })),
      ...assistantRows.map((r) => ({
        role: 'assistant' as const,
        content: r.title && r.title !== '🤖 Personal Agent' ? `${r.title}\n${r.body}` : r.body,
        createdAt: r.created_at,
      })),
    ];

    return turns
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(-limit);
  }

  // === Timers ===
  upsertTimer(params: {
    name: string;
    kind: 'cron' | 'once';
    cronExpr?: string;
    fireAt: string;
    payload: Record<string, unknown>;
    createdBy: 'system' | 'agent';
  }): string {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO timers (id, name, kind, cron_expr, fire_at, payload, enabled, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           kind = excluded.kind,
           cron_expr = excluded.cron_expr,
           fire_at = excluded.fire_at,
           payload = excluded.payload,
           enabled = 1`
      )
      .run(
        id,
        params.name,
        params.kind,
        params.cronExpr ?? null,
        params.fireAt,
        JSON.stringify(params.payload),
        params.createdBy,
        now
      );
    return id;
  }

  getDueTimers(nowIso = new Date().toISOString()): TimerRow[] {
    return this.db
      .prepare(`SELECT * FROM timers WHERE enabled = 1 AND fire_at <= ? ORDER BY fire_at ASC`)
      .all(nowIso) as unknown as TimerRow[];
  }

  listTimers(): TimerRow[] {
    return this.db
      .prepare(`SELECT * FROM timers WHERE enabled = 1 ORDER BY fire_at ASC`)
      .all() as unknown as TimerRow[];
  }

  advanceTimer(id: string, nextFireAt: string | null) {
    const now = new Date().toISOString();
    if (nextFireAt) {
      this.db
        .prepare(`UPDATE timers SET fire_at = ?, last_fired_at = ? WHERE id = ?`)
        .run(nextFireAt, now, id);
    } else {
      this.db
        .prepare(`UPDATE timers SET enabled = 0, last_fired_at = ? WHERE id = ?`)
        .run(now, id);
    }
  }

  // === Pending Approvals (Deferred Tool Calls) ===
  createApproval(params: {
    runId: string;
    chatId?: string;
    toolName: string;
    toolArgs: unknown;
    reason: string;
    contextSnapshot: unknown;
  }): string {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO pending_approvals (
           id, run_id, chat_id, tool_name, tool_args, reason, context_snapshot, status, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
      )
      .run(
        id,
        params.runId,
        params.chatId ?? null,
        params.toolName,
        JSON.stringify(params.toolArgs),
        params.reason,
        JSON.stringify(params.contextSnapshot),
        now
      );
    return id;
  }

  getApproval(id: string): PendingApprovalRow | null {
    const row = this.db
      .prepare(`SELECT * FROM pending_approvals WHERE id = ?`)
      .get(id) as PendingApprovalRow | undefined;
    return row ?? null;
  }

  getLatestPendingApproval(): PendingApprovalRow | null {
    const row = this.db
      .prepare(
        `SELECT * FROM pending_approvals WHERE status = 'pending' ORDER BY created_at DESC LIMIT 1`
      )
      .get() as PendingApprovalRow | undefined;
    return row ?? null;
  }

  resolveApproval(id: string, decision: 'approved' | 'rejected'): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE pending_approvals SET status = ?, resolved_at = ? WHERE id = ? AND status = 'pending'`
      )
      .run(decision, now, id);
    return Number(res.changes) > 0;
  }

  listPendingApprovals(): PendingApprovalRow[] {
    return this.db
      .prepare(`SELECT * FROM pending_approvals WHERE status = 'pending' ORDER BY created_at ASC`)
      .all() as unknown as PendingApprovalRow[];
  }

  /** Tools whose approvals may be turned into a time-boxed trust window. External side effects never are. */
  static readonly TRUSTABLE_TOOLS = new Set(['run_shell']);

  grantApprovalTrust(
    sessionKey: string,
    toolName: string,
    minutes = 30,
    now = new Date()
  ): { expiresAt: string } | null {
    if (!AgentDatabase.TRUSTABLE_TOOLS.has(toolName)) return null;
    const clamped = Math.min(120, Math.max(5, Math.floor(minutes)));
    const expiresAt = new Date(now.getTime() + clamped * 60_000).toISOString();
    this.db
      .prepare(
        `INSERT INTO approval_trust (session_key, tool_name, granted_at, expires_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(session_key, tool_name) DO UPDATE SET granted_at = excluded.granted_at, expires_at = excluded.expires_at`
      )
      .run(sessionKey || 'main', toolName, now.toISOString(), expiresAt);
    return { expiresAt };
  }

  getActiveApprovalTrust(
    sessionKey: string,
    toolName: string,
    now = new Date()
  ): { expiresAt: string } | null {
    const row = this.db
      .prepare(
        `SELECT expires_at FROM approval_trust WHERE session_key = ? AND tool_name = ? AND expires_at > ?`
      )
      .get(sessionKey || 'main', toolName, now.toISOString()) as { expires_at: string } | undefined;
    return row ? { expiresAt: row.expires_at } : null;
  }

  listActiveApprovalTrust(now = new Date()): Array<{ sessionKey: string; toolName: string; expiresAt: string }> {
    const rows = this.db
      .prepare(`SELECT session_key, tool_name, expires_at FROM approval_trust WHERE expires_at > ?`)
      .all(now.toISOString()) as Array<{ session_key: string; tool_name: string; expires_at: string }>;
    return rows.map((r) => ({ sessionKey: r.session_key, toolName: r.tool_name, expiresAt: r.expires_at }));
  }

  revokeApprovalTrust(sessionKey: string, toolName?: string): number {
    const res = toolName
      ? this.db
          .prepare(`DELETE FROM approval_trust WHERE session_key = ? AND tool_name = ?`)
          .run(sessionKey || 'main', toolName)
      : this.db.prepare(`DELETE FROM approval_trust WHERE session_key = ?`).run(sessionKey || 'main');
    return Number(res.changes);
  }

  /**
   * Audit trail for commands that ran WITHOUT a popup (read-only whitelist or an active trust window).
   * Stored next to real approvals with status `auto_approved` so nothing executes unrecorded.
   */
  recordAutoApproval(params: {
    runId: string;
    toolName: string;
    toolArgs: unknown;
    reason: string;
    sessionId: string;
    via: 'safe-readonly' | 'trust-window';
  }): string {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO pending_approvals (
           id, run_id, chat_id, tool_name, tool_args, reason, context_snapshot, status, created_at, resolved_at
         ) VALUES (?, ?, NULL, ?, ?, ?, ?, 'auto_approved', ?, ?)`
      )
      .run(
        id,
        params.runId,
        params.toolName,
        JSON.stringify(params.toolArgs),
        params.reason,
        JSON.stringify({ sessionId: params.sessionId, auto: params.via }),
        now,
        now
      );
    return id;
  }

  // === Outbox ===
  /**
   * Queue a message for delivery.
   * - `broadcast: true` fans it out to EVERY live channel: one visible row (shown in the web chat) plus hidden
   *   mirror rows for the other channels, each with its own retry/failover state.
   * - Otherwise it goes to `channel`, or to a live channel if none was named (never to an unconfigured one).
   * - With no live channel at all the row is addressed to `web` (in-app only).
   * `chatId` is channel-specific: it is only kept for the channel the caller named.
   */
  enqueueOutbox(params: {
    channel?: string;
    chatId?: string;
    /** Channel that `chatId` belongs to (needed when broadcasting, e.g. a Feishu chat id). */
    chatIdChannel?: string;
    sessionId?: string;
    urgency: 'immediate' | 'batch';
    title: string;
    body: string;
    cardMeta?: Record<string, unknown>;
    broadcast?: boolean;
  }): string {
    const now = new Date().toISOString();
    const live = this.liveChannels();
    const targets =
      params.broadcast && this.liveChannelResolver
        ? live.length
          ? live
          : ['web']
        : [params.channel ?? this.defaultChannel()];

    const chatFor = (channel: string): string | null => {
      if (!params.chatId) return null;
      if (params.chatIdChannel) return params.chatIdChannel === channel ? params.chatId : null;
      if (params.channel) return params.chatId; // caller named the channel, so the id is theirs
      return null; // channel picked by us: let the adapter use its own default chat
    };

    const baseMeta: Record<string, unknown> = { ...(params.cardMeta ?? {}) };
    if (params.broadcast) baseMeta.broadcast = true;

    const insert = this.db.prepare(
      `INSERT INTO outbox (id, channel, chat_id, session_id, urgency, title, body, card_meta, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    );

    let primaryId = '';
    targets.forEach((channel, index) => {
      const id = crypto.randomUUID();
      if (index === 0) primaryId = id;
      const meta = index === 0 ? baseMeta : { ...baseMeta, hidden: true, mirrorOf: primaryId };
      insert.run(
        id,
        channel,
        chatFor(channel),
        params.sessionId ?? null,
        params.urgency,
        params.title,
        params.body,
        Object.keys(meta).length ? JSON.stringify(meta) : null,
        now
      );
    });
    return primaryId;
  }

  // === Live-channel awareness (which IM channels are actually configured/connected) ===
  private liveChannelResolver?: () => string[];

  setLiveChannelResolver(resolver: () => string[]) {
    this.liveChannelResolver = resolver;
  }

  liveChannels(): string[] {
    try {
      return this.liveChannelResolver?.() ?? [];
    } catch {
      return [];
    }
  }

  /** Channel for messages that don't name one: a live IM channel, else web-only. Legacy `feishu` without a resolver. */
  defaultChannel(): string {
    if (!this.liveChannelResolver) return 'feishu';
    return this.liveChannels()[0] ?? 'web';
  }

  /** Move a pending message to another channel (e.g. it was addressed to a channel that is no longer live). */
  redirectOutbox(id: string, toChannel: string) {
    this.db.prepare(`UPDATE outbox SET channel = ?, chat_id = NULL WHERE id = ?`).run(toChannel, id);
  }

  // === Alert throttling & incidents (one alert per outage, not one per failure) ===
  /**
   * Returns whether an alert for `key` may be sent now. Within the cooldown it is suppressed and counted,
   * so the next alert can say "N more since last time".
   */
  throttleAlert(
    key: string,
    cooldownMs: number,
    now = new Date()
  ): { send: boolean; suppressedSinceLast: number } {
    const row = this.db
      .prepare(`SELECT last_sent_at, suppressed FROM alert_state WHERE key = ?`)
      .get(key) as { last_sent_at: string | null; suppressed: number } | undefined;

    const due = !row?.last_sent_at || now.getTime() - new Date(row.last_sent_at).getTime() >= cooldownMs;
    if (due) {
      this.db
        .prepare(
          `INSERT INTO alert_state (key, last_sent_at, suppressed) VALUES (?, ?, 0)
           ON CONFLICT(key) DO UPDATE SET last_sent_at = excluded.last_sent_at, suppressed = 0`
        )
        .run(key, now.toISOString());
      return { send: true, suppressedSinceLast: row?.suppressed ?? 0 };
    }
    this.db.prepare(`UPDATE alert_state SET suppressed = suppressed + 1 WHERE key = ?`).run(key);
    return { send: false, suppressedSinceLast: 0 };
  }

  openIncident(key: string, detail = '') {
    this.db
      .prepare(
        `INSERT INTO alert_state (key, incident_open, detail) VALUES (?, 1, ?)
         ON CONFLICT(key) DO UPDATE SET incident_open = 1, detail = excluded.detail`
      )
      .run(key, detail);
  }

  /** True if an incident was open (i.e. a "recovered" notice is due). */
  closeIncident(key: string): boolean {
    const res = this.db
      .prepare(`UPDATE alert_state SET incident_open = 0 WHERE key = ? AND incident_open = 1`)
      .run(key);
    return Number(res.changes) > 0;
  }

  getPendingOutbox(urgency?: 'immediate' | 'batch', nowIso = new Date().toISOString()): OutboxRow[] {
    // Rows waiting out a retry backoff (next_retry_at in the future) are not due yet
    if (urgency) {
      return this.db
        .prepare(
          `SELECT * FROM outbox WHERE status = 'pending' AND urgency = ?
             AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY created_at ASC`
        )
        .all(urgency, nowIso) as unknown as OutboxRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM outbox WHERE status = 'pending'
           AND (next_retry_at IS NULL OR next_retry_at <= ?) ORDER BY created_at ASC`
      )
      .all(nowIso) as unknown as OutboxRow[];
  }

  markOutboxSent(id: string, platformMessageId?: string) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE outbox SET status = 'sent', sent_at = ?, error = NULL, next_retry_at = NULL,
           platform_message_id = COALESCE(?, platform_message_id) WHERE id = ?`
      )
      .run(now, platformMessageId ?? null, id);
  }

  /**
   * Delivery failed. Re-queue with exponential backoff (30s, 60s, 2m, 4m ... capped at 15m) until
   * `maxAttempts` is exhausted, then park it as `failed` (dead). Anthropic's outbox exists precisely
   * so a failed send can be recovered instead of silently lost.
   */
  markOutboxFailed(
    id: string,
    error: string,
    maxAttempts = 5,
    now = new Date()
  ): { action: 'retry' | 'dead'; attempts: number; nextRetryAt: string | null } {
    const row = this.db.prepare(`SELECT retry_count FROM outbox WHERE id = ?`).get(id) as
      | { retry_count: number | null }
      | undefined;
    const attempts = (row?.retry_count ?? 0) + 1;

    if (attempts >= maxAttempts) {
      this.db
        .prepare(
          `UPDATE outbox SET status = 'failed', retry_count = ?, next_retry_at = NULL, error = ? WHERE id = ?`
        )
        .run(attempts, error, id);
      return { action: 'dead', attempts, nextRetryAt: null };
    }

    const delayMs = Math.min(30_000 * 2 ** (attempts - 1), 15 * 60_000);
    const nextRetryAt = new Date(now.getTime() + delayMs).toISOString();
    this.db
      .prepare(
        `UPDATE outbox SET status = 'pending', retry_count = ?, next_retry_at = ?, error = ? WHERE id = ?`
      )
      .run(attempts, nextRetryAt, error, id);
    return { action: 'retry', attempts, nextRetryAt };
  }

  /**
   * Which conversation does a user's IM reply belong to? Look up the outbound platform message
   * the user replied to. `matched` distinguishes "replied to a known message in main" from "unknown".
   */
  findReplySession(params: {
    channel: string;
    platformMessageIds: string[];
  }): { matched: boolean; sessionId: string | null } {
    for (const pid of params.platformMessageIds.filter(Boolean)) {
      const row = this.db
        .prepare(
          `SELECT session_id FROM outbox WHERE channel = ? AND platform_message_id = ?
           ORDER BY created_at DESC LIMIT 1`
        )
        .get(params.channel, pid) as { session_id: string | null } | undefined;
      if (row) return { matched: true, sessionId: row.session_id ?? null };
    }
    return { matched: false, sessionId: null };
  }

  /**
   * Fallback for platforms that only expose the quoted TEXT of a reply (no message id):
   * match the quote against our recent outbound messages to that chat.
   */
  findReplySessionByQuote(params: {
    channel: string;
    chatId?: string | null;
    quotedText: string;
  }): { matched: boolean; sessionId: string | null } {
    const snippet = params.quotedText.replace(/\s+/g, ' ').trim().slice(0, 40);
    if (snippet.length < 8) return { matched: false, sessionId: null };
    const escaped = snippet.replace(/[\\%_]/g, (c) => `\\${c}`);
    const row = this.db
      .prepare(
        `SELECT session_id FROM outbox
         WHERE channel = ? AND (? IS NULL OR chat_id IS NULL OR chat_id = ?)
           AND (body LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')
         ORDER BY created_at DESC LIMIT 1`
      )
      .get(
        params.channel,
        params.chatId ?? null,
        params.chatId ?? null,
        `%${escaped}%`,
        `%${escaped}%`
      ) as { session_id: string | null } | undefined;
    return row ? { matched: true, sessionId: row.session_id ?? null } : { matched: false, sessionId: null };
  }

  /**
   * Retries on one channel are exhausted: hand the SAME message to another live channel instead of
   * losing it. Chat ids are channel-specific, so the target falls back to that channel's default chat.
   * Records which channels were tried (so we never ping-pong) and why, visibly in the message itself.
   */
  rerouteOutbox(params: {
    id: string;
    toChannel: string;
    triedChannels: string[];
    fromChannel: string;
    error: string;
  }): void {
    const row = this.db.prepare(`SELECT body, card_meta FROM outbox WHERE id = ?`).get(params.id) as
      | { body: string; card_meta: string | null }
      | undefined;
    if (!row) return;

    let meta: Record<string, unknown> = {};
    try {
      meta = row.card_meta ? (JSON.parse(row.card_meta) as Record<string, unknown>) : {};
    } catch {
      meta = {};
    }
    // updateMessageId points at a card on the failed platform; meaningless on the new one
    delete meta.updateMessageId;
    meta.triedChannels = params.triedChannels;
    meta.failoverFrom = params.fromChannel;

    const note = `\n\n> ↪️ 原渠道 ${params.fromChannel} 多次投递失败（${params.error.slice(0, 120)}），已改由 ${params.toChannel} 补发。`;
    this.db
      .prepare(
        `UPDATE outbox SET channel = ?, chat_id = NULL, status = 'pending', retry_count = 0,
           next_retry_at = NULL, error = ?, body = ?, card_meta = ?, platform_message_id = NULL WHERE id = ?`
      )
      .run(
        params.toChannel,
        params.error,
        row.body + note,
        JSON.stringify(meta),
        params.id
      );
  }

  getInboxEvent(id: string): InboxEvent | null {
    const row = this.db.prepare(`SELECT * FROM event_inbox WHERE id = ?`).get(id) as
      | InboxEvent
      | undefined;
    return row ?? null;
  }

  /** Other not-yet-claimed messages from the same chat — candidates to fold into one run. */
  listPendingChatSiblings(event: InboxEvent, limit = 20, nowIso = new Date().toISOString()): InboxEvent[] {
    return this.db
      .prepare(
        `SELECT * FROM event_inbox
         WHERE status = 'pending' AND id <> ? AND source_type = ? AND source_id = ?
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY created_at ASC LIMIT ?`
      )
      .all(event.id, event.source_type, event.source_id, nowIso, limit) as unknown as InboxEvent[];
  }

  /** Atomically take ownership of events (pending -> processing). Returns the ids actually claimed. */
  claimEvents(ids: string[]): string[] {
    const claimed: string[] = [];
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE event_inbox SET status = 'processing', updated_at = ? WHERE id = ? AND status = 'pending'`
    );
    for (const id of ids) {
      if (Number(stmt.run(now, id).changes) > 0) claimed.push(id);
    }
    return claimed;
  }

  // === Runs & Token Ledger ===
  startRun(triggerEventId: string | null, triggerType: string, model?: string): string {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO runs (id, trigger_event_id, trigger_type, model, status, started_at)
         VALUES (?, ?, ?, ?, 'running', ?)`
      )
      .run(id, triggerEventId, triggerType, model ?? null, now);
    return id;
  }

  finishRun(
    id: string,
    status: 'completed' | 'deferred' | 'failed',
    stats: { inputTokens?: number; outputTokens?: number; summary?: string }
  ) {
    const now = new Date().toISOString();
    const safeInputTokens =
      typeof stats.inputTokens === 'number' && Number.isFinite(stats.inputTokens)
        ? Math.max(0, Math.round(stats.inputTokens))
        : 0;
    const safeOutputTokens =
      typeof stats.outputTokens === 'number' && Number.isFinite(stats.outputTokens)
        ? Math.max(0, Math.round(stats.outputTokens))
        : 0;
    this.db
      .prepare(
        `UPDATE runs
         SET status = ?, input_tokens = ?, output_tokens = ?, summary = ?, finished_at = ?
         WHERE id = ?`
      )
      .run(
        status,
        safeInputTokens,
        safeOutputTokens,
        stats.summary ?? null,
        now,
        id
      );
  }

  getUsageSummaryToday(): { runs: number; inputTokens: number; outputTokens: number } {
    const dayPrefix = new Date().toISOString().slice(0, 10);
    const row = this.db
      .prepare(
        `SELECT COUNT(*) as runs,
                COALESCE(SUM(input_tokens), 0) as inputTokens,
                COALESCE(SUM(output_tokens), 0) as outputTokens
         FROM runs WHERE started_at LIKE ?`
      )
      .get(`${dayPrefix}%`) as { runs: number; inputTokens: number; outputTokens: number };
    return row;
  }

  // === Connector Health (Watchdog) ===
  recordConnectorSuccess(connectorId: string) {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO connector_health (connector_id, consecutive_failures, last_success_at, last_error, updated_at)
         VALUES (?, 0, ?, NULL, ?)
         ON CONFLICT(connector_id) DO UPDATE SET
           consecutive_failures = 0,
           last_success_at = excluded.last_success_at,
           last_error = NULL,
           updated_at = excluded.updated_at`
      )
      .run(connectorId, now, now);
  }

  recordConnectorFailure(connectorId: string, error: string): number {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO connector_health (connector_id, consecutive_failures, last_error, updated_at)
         VALUES (?, 1, ?, ?)
         ON CONFLICT(connector_id) DO UPDATE SET
           consecutive_failures = connector_health.consecutive_failures + 1,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`
      )
      .run(connectorId, error, now);

    const row = this.db
      .prepare(`SELECT consecutive_failures FROM connector_health WHERE connector_id = ?`)
      .get(connectorId) as { consecutive_failures: number };
    return row.consecutive_failures;
  }

  close() {
    this.db.close();
  }
}
