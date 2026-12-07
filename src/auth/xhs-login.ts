import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createLogger } from '../utils/logger.js';

const log = createLogger('xhs-login');
let activeXhsProc: ChildProcess | null = null;
let lastXhsError: string | null = null;

function getCookiePath(): string {
  return path.join(os.homedir(), '.mcp', 'rednote', 'cookies.json');
}

export function isXhsConnected(): boolean {
  const p = getCookiePath();
  if (!fs.existsSync(p)) return false;
  try {
    const raw = fs.readFileSync(p, 'utf-8').trim();
    return raw.length > 10;
  } catch {
    return false;
  }
}

export function getXhsStatus(): { connected: boolean; running: boolean; error: string | null } {
  return {
    connected: isXhsConnected(),
    running: Boolean(activeXhsProc && !activeXhsProc.killed),
    error: lastXhsError,
  };
}

/**
 * Launches `npx -y rednote-mcp init` to pop up the official Xiaohongshu QR login window.
 * Once the user scans with the Xiaohongshu App, cookies are persisted to ~/.mcp/rednote/cookies.json.
 */
export function launchXhsQrLogin(): { launched: boolean; cookiePath: string } {
  if (activeXhsProc && !activeXhsProc.killed) {
    activeXhsProc.kill();
    activeXhsProc = null;
  }
  lastXhsError = null;

  const proc = spawn('npx', ['-y', 'rednote-mcp', 'init'], {
    env: { ...process.env },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: false,
  });
  activeXhsProc = proc;

  let errBuf = '';
  proc.stderr.on('data', (d: Buffer) => {
    errBuf += d.toString('utf-8');
  });
  proc.stdout.on('data', (d: Buffer) => {
    const text = d.toString('utf-8');
    if (text.includes('Error')) errBuf += text;
  });

  proc.on('error', (err) => {
    lastXhsError = err.message;
    log.error('rednote-mcp spawn error', { error: err.message });
  });

  proc.on('exit', (code) => {
    if (activeXhsProc === proc) activeXhsProc = null;
    if (!isXhsConnected() && (code !== 0 || errBuf)) {
      lastXhsError = errBuf.trim().split('\n')[0] || `进程退出 (code=${code})`;
      log.warn('rednote-mcp init failed', { code, error: lastXhsError });
    } else {
      log.info('rednote-mcp init exited', { connected: isXhsConnected() });
    }
  });

  log.info('Launched rednote-mcp init for Xiaohongshu QR login');
  return { launched: true, cookiePath: getCookiePath() };
}

export function logoutXhs(): void {
  const p = getCookiePath();
  if (fs.existsSync(p)) {
    fs.unlinkSync(p);
  }
  lastXhsError = null;
}
