import type { AgentDatabase } from '../db/index.js';

/**
 * Standard PullConnector plugin interface so community/custom data sources
 * can be dropped in without modifying the core harness.
 */
export interface PullConnector {
  readonly id: string;
  readonly intervalMinutes: number;
  poll(db: AgentDatabase): Promise<number>;
}
