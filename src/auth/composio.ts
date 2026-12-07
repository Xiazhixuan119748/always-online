import { Composio } from '@composio/core';
import { createLogger } from '../utils/logger.js';

const log = createLogger('composio');

export interface ComposioToolkitItem {
  slug: string;
  name: string;
  description: string;
  icon: string;
  connected: boolean;
}

export const SUPPORTED_TOOLKITS: Array<Omit<ComposioToolkitItem, 'connected'>> = [
  { slug: 'gmail', name: 'Gmail 邮箱', description: '自动读取重要邮件、账单与验证码', icon: '📧' },
  { slug: 'googlecalendar', name: 'Google 日历', description: '日程同步与会前主动提醒', icon: '📅' },
  { slug: 'github', name: 'GitHub', description: '监控关注仓库发版、PR 与通知', icon: '🐙' },
  { slug: 'outlook', name: 'Outlook 邮箱与日历', description: '读取 Microsoft 邮箱与日程', icon: '📮' },
  { slug: 'notion', name: 'Notion 笔记', description: '检索个人知识库与自动归档', icon: '📝' },
  { slug: 'slack', name: 'Slack', description: '关注频道重要消息与 @提醒', icon: '💬' },
];

export function isComposioConfigured(): boolean {
  return Boolean(process.env.COMPOSIO_API_KEY?.trim());
}

function getClient(): Composio {
  const apiKey = process.env.COMPOSIO_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('尚未配置 COMPOSIO_API_KEY');
  }
  return new Composio({ apiKey });
}

function getUserId(): string {
  return process.env.COMPOSIO_USER_ID?.trim() || 'personal-agent-owner';
}

export async function listComposioToolkits(): Promise<ComposioToolkitItem[]> {
  if (!isComposioConfigured()) {
    return SUPPORTED_TOOLKITS.map((t) => ({ ...t, connected: false }));
  }

  try {
    const composio = getClient();
    const session = await composio.create(getUserId());
    const result = await session.toolkits({
      toolkits: SUPPORTED_TOOLKITS.map((t) => t.slug),
    });

    const activeMap = new Map<string, boolean>();
    for (const item of result.items ?? []) {
      activeMap.set(item.slug.toLowerCase(), Boolean(item.connection?.isActive));
    }

    return SUPPORTED_TOOLKITS.map((t) => ({
      ...t,
      connected: activeMap.get(t.slug) ?? false,
    }));
  } catch (err) {
    log.warn('Failed to fetch Composio toolkit statuses', { error: String(err) });
    return SUPPORTED_TOOLKITS.map((t) => ({ ...t, connected: false }));
  }
}

export async function createComposioAuthorizeUrl(
  toolkitSlug: string,
  callbackUrl: string
): Promise<string> {
  const composio = getClient();
  const session = await composio.create(getUserId());
  const connReq = await session.authorize(toolkitSlug, { callbackUrl });
  if (!connReq.redirectUrl) {
    throw new Error(`Composio 未返回 ${toolkitSlug} 的授权跳转链接`);
  }
  return connReq.redirectUrl;
}
