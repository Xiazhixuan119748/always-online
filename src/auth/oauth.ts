import crypto from 'node:crypto';
import type { AgentDatabase } from '../db/index.js';

export type OAuthProviderId = 'feishu' | 'google' | 'github' | 'microsoft';

export interface OAuthProviderStatus {
  id: OAuthProviderId;
  name: string;
  description: string;
  clientConfigured: boolean;
  connected: boolean;
  accountLabel: string | null;
  redirectUri: string;
}

interface PendingState {
  provider: OAuthProviderId;
  redirectUri: string;
  createdAt: number;
}

const stateStore = new Map<string, PendingState>();

function pruneStates() {
  const cutoff = Date.now() - 10 * 60_000;
  for (const [k, v] of stateStore.entries()) {
    if (v.createdAt < cutoff) stateStore.delete(k);
  }
}

function getClientCreds(provider: OAuthProviderId): { clientId: string; clientSecret: string } {
  switch (provider) {
    case 'feishu':
      return {
        clientId: process.env.FEISHU_APP_ID ?? '',
        clientSecret: process.env.FEISHU_APP_SECRET ?? '',
      };
    case 'google':
      return {
        clientId: process.env.GOOGLE_CLIENT_ID ?? '',
        clientSecret: process.env.GOOGLE_CLIENT_SECRET ?? '',
      };
    case 'github':
      return {
        clientId: process.env.GITHUB_CLIENT_ID ?? '',
        clientSecret: process.env.GITHUB_CLIENT_SECRET ?? '',
      };
    case 'microsoft':
      return {
        clientId: process.env.MICROSOFT_CLIENT_ID ?? '',
        clientSecret: process.env.MICROSOFT_CLIENT_SECRET ?? '',
      };
  }
}

export function listOAuthStatuses(db: AgentDatabase, origin: string): OAuthProviderStatus[] {
  const tokens = new Map(db.listOAuthTokens().map((t) => [t.provider, t]));
  const defs: Array<{ id: OAuthProviderId; name: string; description: string }> = [
    { id: 'feishu', name: '飞书 (Feishu)', description: '消息机器人、日历与飞书邮箱授权' },
    { id: 'google', name: 'Google (Gmail + 日历)', description: '自动读取重要邮件与 Google 日历提醒' },
    { id: 'github', name: 'GitHub', description: '监控关注仓库 Release、通知与动态' },
    { id: 'microsoft', name: 'Microsoft (Outlook + 日历)', description: 'Outlook 邮箱与日程同步' },
  ];

  return defs.map((d) => {
    const creds = getClientCreds(d.id);
    const tok = tokens.get(d.id);
    return {
      ...d,
      clientConfigured: Boolean(creds.clientId && creds.clientSecret),
      connected: Boolean(tok),
      accountLabel: tok?.account_label ?? null,
      redirectUri: `${origin}/api/v1/oauth/${d.id}/callback`,
    };
  });
}

export function buildOAuthAuthorizeUrl(provider: OAuthProviderId, origin: string): string {
  const { clientId } = getClientCreds(provider);
  if (!clientId) {
    throw new Error(`未配置 ${provider} 的 Client ID / App ID`);
  }

  pruneStates();
  const state = crypto.randomBytes(16).toString('hex');
  const redirectUri = `${origin}/api/v1/oauth/${provider}/callback`;
  stateStore.set(state, { provider, redirectUri, createdAt: Date.now() });

  switch (provider) {
    case 'feishu': {
      const u = new URL('https://open.feishu.cn/open-apis/authen/v1/authorize');
      u.searchParams.set('app_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('state', state);
      return u.toString();
    }
    case 'google': {
      const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('access_type', 'offline');
      u.searchParams.set('prompt', 'consent');
      u.searchParams.set(
        'scope',
        'openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly'
      );
      u.searchParams.set('state', state);
      return u.toString();
    }
    case 'github': {
      const u = new URL('https://github.com/login/oauth/authorize');
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('scope', 'read:user notifications repo');
      u.searchParams.set('state', state);
      return u.toString();
    }
    case 'microsoft': {
      const u = new URL('https://login.microsoftonline.com/common/oauth2/v2.0/authorize');
      u.searchParams.set('client_id', clientId);
      u.searchParams.set('redirect_uri', redirectUri);
      u.searchParams.set('response_type', 'code');
      u.searchParams.set('scope', 'offline_access User.Read Mail.Read Calendars.Read');
      u.searchParams.set('state', state);
      return u.toString();
    }
  }
}

export async function handleOAuthCallback(
  provider: OAuthProviderId,
  code: string,
  state: string,
  db: AgentDatabase
): Promise<{ accountLabel: string | null }> {
  const saved = stateStore.get(state);
  if (!saved || saved.provider !== provider) {
    throw new Error('OAuth state 校验失败或已过期，请重新点击连接');
  }
  stateStore.delete(state);

  const { clientId, clientSecret } = getClientCreds(provider);
  if (!clientId || !clientSecret) {
    throw new Error(`未配置 ${provider} 的 OAuth Client Secret`);
  }

  if (provider === 'github') {
    const res = await fetch('https://github.com/login/oauth/access_token', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: saved.redirectUri,
      }),
    });
    const data = (await res.json()) as { access_token?: string; scope?: string; error?: string };
    if (!data.access_token) throw new Error(data.error || 'GitHub token exchange failed');

    let accountLabel: string | null = null;
    try {
      const uRes = await fetch('https://api.github.com/user', {
        headers: { Authorization: `Bearer ${data.access_token}`, 'User-Agent': 'AlwaysOnAgent' },
      });
      const u = (await uRes.json()) as { login?: string };
      accountLabel = u.login ?? null;
    } catch {
      // ignore
    }

    db.upsertOAuthToken({
      provider,
      accessToken: data.access_token,
      scope: data.scope ?? null,
      accountLabel,
    });
    return { accountLabel };
  }

  if (provider === 'google') {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: saved.redirectUri,
      }),
    });
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error?: string;
    };
    if (!data.access_token) throw new Error(data.error || 'Google token exchange failed');

    let accountLabel: string | null = null;
    try {
      const uRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
        headers: { Authorization: `Bearer ${data.access_token}` },
      });
      const u = (await uRes.json()) as { email?: string };
      accountLabel = u.email ?? null;
    } catch {
      // ignore
    }

    db.upsertOAuthToken({
      provider,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000).toISOString() : null,
      scope: data.scope ?? null,
      accountLabel,
    });
    return { accountLabel };
  }

  if (provider === 'microsoft') {
    const res = await fetch('https://login.microsoftonline.com/common/oauth2/v2.0/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: saved.redirectUri,
      }),
    });
    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      scope?: string;
      error_description?: string;
    };
    if (!data.access_token) throw new Error(data.error_description || 'Microsoft token exchange failed');

    db.upsertOAuthToken({
      provider,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? null,
      expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000).toISOString() : null,
      scope: data.scope ?? null,
      accountLabel: 'Microsoft Account',
    });
    return { accountLabel: 'Microsoft Account' };
  }

  // Feishu OAuth v2 token exchange
  const res = await fetch('https://open.feishu.cn/open-apis/authen/v2/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: clientId,
      client_secret: clientSecret,
      code,
      redirect_uri: saved.redirectUri,
    }),
  });
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
    error_description?: string;
  };
  if (!data.access_token) throw new Error(data.error_description || 'Feishu token exchange failed');

  db.upsertOAuthToken({
    provider,
    accessToken: data.access_token,
    refreshToken: data.refresh_token ?? null,
    expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000).toISOString() : null,
    scope: data.scope ?? null,
    accountLabel: '飞书已授权用户',
  });
  return { accountLabel: '飞书已授权用户' };
}
