import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import QRCode from 'qrcode';

const execFileAsync = promisify(execFile);

function getDouyinBin(): string {
  return path.join(os.homedir(), '.local', 'bin', 'douyin-open-cli');
}

function parseLastJsonLine(output: string): Record<string, unknown> {
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.startsWith('{') && l.endsWith('}'));
  if (lines.length === 0) {
    throw new Error(`未解析到 douyin-open-cli JSON 输出: ${output.slice(-200)}`);
  }
  return JSON.parse(lines[lines.length - 1]) as Record<string, unknown>;
}

export async function getDouyinAuthStatus(): Promise<{ installed: boolean; loggedIn: boolean }> {
  const bin = getDouyinBin();
  if (!fs.existsSync(bin)) return { installed: false, loggedIn: false };
  try {
    const { stdout } = await execFileAsync(bin, ['auth', 'status', '--output', 'json'], {
      timeout: 8000,
    });
    const parsed = parseLastJsonLine(stdout);
    const data = (parsed.data as Record<string, unknown> | undefined) ?? {};
    const loggedIn = Boolean(
      parsed.ok &&
        (data.authorized === true ||
          data.logged_in === true ||
          data.authenticated === true ||
          data.status === 'authorized' ||
          data.status === 'authenticated')
    );
    return { installed: true, loggedIn };
  } catch {
    return { installed: true, loggedIn: false };
  }
}

export async function beginDouyinQrLogin(): Promise<{
  qrDataUrl: string;
  expiresAt?: string;
  verificationUrl?: string;
}> {
  const bin = getDouyinBin();
  if (!fs.existsSync(bin)) {
    throw new Error('本机尚未安装 ~/.local/bin/douyin-open-cli');
  }
  const { stdout, stderr } = await execFileAsync(
    bin,
    ['auth', 'login', '--begin', '--force', '--output', 'json'],
    { timeout: 15_000 }
  );
  const parsed = parseLastJsonLine(`${stdout}\n${stderr}`);
  const data = (parsed.data as Record<string, unknown> | undefined) ?? {};
  const qrPath = typeof data.qr_image_path === 'string' ? data.qr_image_path : '';
  const verificationUrl =
    typeof data.verification_url === 'string' ? data.verification_url : undefined;

  let qrDataUrl = '';
  if (qrPath && fs.existsSync(qrPath)) {
    const buf = fs.readFileSync(qrPath);
    qrDataUrl = `data:image/png;base64,${buf.toString('base64')}`;
  } else if (verificationUrl) {
    qrDataUrl = await QRCode.toDataURL(verificationUrl, { width: 240, margin: 2 });
  } else {
    throw new Error('抖音 CLI 未返回二维码数据');
  }

  return {
    qrDataUrl,
    expiresAt: typeof data.expires_at === 'string' ? data.expires_at : undefined,
    verificationUrl,
  };
}

export async function pollDouyinQrLogin(): Promise<{
  status: 'pending' | 'authorized' | 'expired' | 'error';
  connected: boolean;
}> {
  const bin = getDouyinBin();
  if (!fs.existsSync(bin)) return { status: 'error', connected: false };
  try {
    const { stdout, stderr } = await execFileAsync(
      bin,
      ['auth', 'login', '--complete', '--output', 'json'],
      { timeout: 10_000 }
    );
    const parsed = parseLastJsonLine(`${stdout}\n${stderr}`);
    const data = (parsed.data as Record<string, unknown> | undefined) ?? {};
    const st = String(data.status || '').toLowerCase();

    if (
      st === 'authorized' ||
      st === 'authenticated' ||
      st === 'completed' ||
      st === 'success' ||
      data.authorized === true
    ) {
      return { status: 'authorized', connected: true };
    }
    if (st === 'expired') {
      return { status: 'expired', connected: false };
    }
    return { status: 'pending', connected: false };
  } catch {
    return { status: 'pending', connected: false };
  }
}

export async function logoutDouyin(): Promise<void> {
  const bin = getDouyinBin();
  if (!fs.existsSync(bin)) return;
  try {
    await execFileAsync(bin, ['auth', 'logout'], { timeout: 8000 });
  } catch {
    // ignore
  }
}
