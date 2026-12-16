import type { AppConfig } from '../../config/index.js';
import type { AgentDatabase } from '../../db/index.js';
import { pollRssFeeds } from './rss.js';
import { pollGitHub } from './github.js';
import { pollImapEmails } from './imap.js';
import { pollCalendarFeeds } from './caldav.js';
import { AgentMailWatcher, getAgentMailStatus, pollAgentMailInbox } from '../../auth/agent-mail.js';
import type { PullConnector } from '../types.js';
import { createLogger } from '../../utils/logger.js';

const log = createLogger('pull-scheduler');

/**
 * Deterministic Layer-1 Pull Scheduler (0 Tokens).
 * Periodically polls configured RSS, GitHub, and IMAP connectors and writes
 * deduplicated events into `event_inbox`, waking the InboxWorker only when new data arrives.
 */
export class PullConnectorScheduler {
  private intervals: NodeJS.Timeout[] = [];
  private imapInterval: NodeJS.Timeout | null = null;
  private agentMailInterval: NodeJS.Timeout | null = null;
  private agentMailWatcher: AgentMailWatcher | null = null;
  private customConnectors: PullConnector[] = [];

  constructor(
    private readonly config: AppConfig,
    private readonly db: AgentDatabase,
    private readonly onNewEvents: () => void
  ) {}

  registerConnector(connector: PullConnector) {
    this.customConnectors.push(connector);
  }

  start() {
    const { rss, github, imap, calendar } = this.config.sources.connectors;

    if (rss.enabled && rss.feeds.length > 0) {
      const run = async () => {
        const added = await pollRssFeeds(rss.feeds, this.db);
        if (added > 0) {
          log.info(`RSS pulled ${added} new item(s)`);
          this.onNewEvents();
        }
      };
      void run();
      this.intervals.push(setInterval(() => void run(), rss.intervalMinutes * 60_000));
      log.info(`RSS connector scheduled every ${rss.intervalMinutes}m (${rss.feeds.length} feeds)`);
    }

    if (github.enabled && github.watchReleases.length > 0) {
      const run = async () => {
        const added = await pollGitHub(github, this.config.env.GITHUB_TOKEN, this.db);
        if (added > 0) {
          log.info(`GitHub pulled ${added} new release(s)`);
          this.onNewEvents();
        }
      };
      void run();
      this.intervals.push(setInterval(() => void run(), github.intervalMinutes * 60_000));
      log.info(`GitHub connector scheduled every ${github.intervalMinutes}m`);
    }

    if (imap.enabled) {
      this.startOrRestartImap(imap.intervalMinutes);
    }

    // Auto-start QQ Agent Mail real-time +watch listener if already authorized
    void getAgentMailStatus().then((st) => {
      if (st.connected) this.startOrRestartAgentMail();
    });

    if (calendar.enabled && calendar.feeds.length > 0) {
      const run = async () => {
        const added = await pollCalendarFeeds(calendar.feeds, this.db);
        if (added > 0) {
          log.info(`Calendar pulled ${added} upcoming reminder(s)`);
          this.onNewEvents();
        }
      };
      void run();
      this.intervals.push(setInterval(() => void run(), calendar.intervalMinutes * 60_000));
      log.info(`Calendar connector scheduled every ${calendar.intervalMinutes}m`);
    }

    for (const conn of this.customConnectors) {
      const run = async () => {
        const added = await conn.poll(this.db);
        if (added > 0) {
          log.info(`Custom connector "${conn.id}" pulled ${added} event(s)`);
          this.onNewEvents();
        }
      };
      void run();
      this.intervals.push(setInterval(() => void run(), conn.intervalMinutes * 60_000));
      log.info(`Custom connector "${conn.id}" scheduled every ${conn.intervalMinutes}m`);
    }
  }

  /**
   * Dynamically starts or restarts periodic IMAP polling immediately after a user connects
   * QQ/163/custom email in the Web UI — zero server restart required.
   */
  startOrRestartImap(intervalMinutes = 5) {
    this.stopImap();
    const imapCfg = this.config.sources.connectors.imap;
    const run = async () => {
      const added = await pollImapEmails(imapCfg, this.db);
      if (added > 0) {
        log.info(`IMAP pulled ${added} new email(s)`);
        this.onNewEvents();
      }
    };
    void run();
    this.imapInterval = setInterval(() => void run(), intervalMinutes * 60_000);
    log.info(`IMAP email watcher active (polling every ${intervalMinutes}m)`);
  }

  stopImap() {
    if (this.imapInterval) {
      clearInterval(this.imapInterval);
      this.imapInterval = null;
      log.info('IMAP email watcher stopped');
    }
  }

  startOrRestartAgentMail(fallbackIntervalMinutes = 15) {
    this.stopAgentMail();

    // 1. Start real-time push listener via `agently-cli message +watch` (NDJSON)
    this.agentMailWatcher = new AgentMailWatcher(this.db, this.onNewEvents);
    void this.agentMailWatcher.start();

    // 2. Run one initial sync + low-frequency reconciliation fallback (idempotent)
    const syncOnce = async () => {
      const added = await pollAgentMailInbox(this.db);
      if (added > 0) {
        log.info(`QQ Agent Mail sync pulled ${added} new email(s)`);
        this.onNewEvents();
      }
    };
    void syncOnce();
    this.agentMailInterval = setInterval(() => void syncOnce(), fallbackIntervalMinutes * 60_000);
    log.info(
      `QQ Agent Mail real-time +watch active (with ${fallbackIntervalMinutes}m reconciliation fallback)`
    );
  }

  stopAgentMail() {
    if (this.agentMailWatcher) {
      this.agentMailWatcher.stop();
      this.agentMailWatcher = null;
    }
    if (this.agentMailInterval) {
      clearInterval(this.agentMailInterval);
      this.agentMailInterval = null;
      log.info('QQ Agent Mail watcher stopped');
    }
  }

  stop() {
    this.stopImap();
    this.stopAgentMail();
    for (const timer of this.intervals) clearInterval(timer);
    this.intervals = [];
    log.info('PullConnectorScheduler stopped');
  }
}
