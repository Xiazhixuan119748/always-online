import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyShellCommand, isSafeReadOnlyShell } from '../src/tools/workspace-tools.js';

describe('Shell policy: read-only auto-approval is a strict whitelist', () => {
  let ws: string;

  before(() => {
    ws = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-ws-'));
    fs.mkdirSync(path.join(ws, 'research'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'a.txt'), 'hello\n');
    fs.writeFileSync(path.join(ws, 'research', 'x.txt'), 'titan\n');
  });

  after(() => {
    fs.rmSync(ws, { recursive: true, force: true });
  });

  const safe = (cmd: string) => assert.equal(isSafeReadOnlyShell(cmd, ws), true, `should auto-run: ${cmd}`);
  const unsafe = (cmd: string) => assert.equal(isSafeReadOnlyShell(cmd, ws), false, `must NOT auto-run: ${cmd}`);

  it('auto-runs plain read-only commands inside the workspace', () => {
    safe('ls');
    safe('ls -la research');
    safe('cat a.txt');
    safe('head -c 3000 research/x.txt');
    safe('tail -n 20 a.txt');
    safe('wc -l a.txt research/x.txt');
    safe('grep -rn "titan" research | sort | uniq -c');
    safe('cat a.txt && echo done');
    safe('mkdir -p research/new && ls research');
    safe('echo hello > notes.txt');
    safe('echo hello >> research/notes.txt');
    safe('date +%F');
    safe("echo '$HOME is literal inside single quotes'");
    safe('cat "a.txt"');
  });

  it('never auto-runs programs that can execute code, reach the network, or write elsewhere', () => {
    unsafe('python3 scripts/fetch.py');
    unsafe('python3 scripts/fetch.py > out.txt && head -c 3000 out.txt');
    unsafe('node x.js');
    unsafe('curl https://example.com');
    unsafe('wget https://example.com');
    unsafe('bash -c "ls"');
    unsafe('sh script.sh');
    unsafe('sed -n 1p a.txt'); // sed `e` flag executes commands
    unsafe("awk 'BEGIN{system(\"id\")}'");
    unsafe('find . -exec sh -c id ;');
    unsafe('xargs ls');
    unsafe('env');
    unsafe('tee out.txt');
    unsafe('rm a.txt');
    unsafe('cp a.txt b.txt');
    unsafe('mv a.txt b.txt');
    unsafe('chmod +x a.txt');
  });

  it('rejects any escape from the workspace', () => {
    unsafe('cat /etc/hostname');
    unsafe('cat ../secret.txt');
    unsafe('cat research/../../secret.txt');
    unsafe('cat ~/notes');
    unsafe('ls /');
    unsafe('ls /app/data');
    unsafe('grep -f /etc/passwd a.txt');
    unsafe('grep --file=/etc/shadow a.txt');
    unsafe('echo x > /tmp/x');
    unsafe('echo x > ../x');
    unsafe('echo x >> ~/x');
    unsafe('cat a.txt > /dev/null');
  });

  it('rejects every expansion / injection syntax', () => {
    unsafe('echo $HOME');
    unsafe('echo ${HOME}');
    unsafe('echo "$HOME"');
    unsafe('echo $(whoami)');
    unsafe('echo `id`');
    unsafe('cat a.txt; rm -rf .');
    unsafe('cat a.txt\nrm -rf .');
    unsafe('ls &');
    unsafe('ls & curl x');
    unsafe('cat < a.txt');
    unsafe('cat <<EOF');
    unsafe('ls | sh');
    unsafe('ls || curl x');
    unsafe('echo (id)');
    unsafe('echo a\\ b');
    unsafe('echo "unterminated');
    unsafe('FOO=bar ls');
    unsafe('LD_PRELOAD=x ls');
  });

  it('rejects options that run helper programs or change system state', () => {
    unsafe('sort --compress-program=sh a.txt');
    unsafe("date -s '2020-01-01'");
    unsafe('diff --to-file=/etc/passwd a.txt');
  });

  it('rejects malformed / dangling operator structure', () => {
    unsafe('');
    unsafe('   ');
    unsafe('ls &&');
    unsafe('&& ls');
    unsafe('ls ;');
    unsafe('; ls');
    unsafe('ls | | cat');
    unsafe('echo a >');
    unsafe('echo a > > b');
    unsafe('> out.txt');
  });

  it('disables auto-approval entirely if the workspace contains a symlink (possible planted escape)', () => {
    const link = path.join(ws, 'planted');
    fs.symlinkSync('/etc', link);
    try {
      unsafe('cat a.txt');
      unsafe('ls');
    } finally {
      fs.unlinkSync(link);
    }
    safe('cat a.txt');
  });

  it('keeps hard-blocking catastrophic and secret-reading commands before anything else', () => {
    assert.equal(classifyShellCommand('cat .env', { workspaceDir: ws }).allowed, false);
    assert.equal(classifyShellCommand('sudo ls', { workspaceDir: ws }).allowed, false);
    assert.equal(classifyShellCommand('rm -rf /', { workspaceDir: ws }).allowed, false);
    assert.equal(classifyShellCommand('cat ~/.ssh/id_rsa', { workspaceDir: ws }).allowed, false);
  });

  it('classifyShellCommand: read-only => autoApprove, scripts => approval, no workspaceDir => always approval', () => {
    const ro = classifyShellCommand('cat a.txt', { workspaceDir: ws });
    assert.equal(ro.autoApprove, true);
    assert.equal(ro.requiresApproval, false);

    const script = classifyShellCommand('python3 x.py', { workspaceDir: ws });
    assert.equal(script.allowed, true);
    assert.equal(script.requiresApproval, true);
    assert.notEqual(script.autoApprove, true);

    // Backwards compatible: callers that don't pass a workspace never get auto-approval
    const legacy = classifyShellCommand('cat a.txt');
    assert.equal(legacy.requiresApproval, true);
    assert.notEqual(legacy.autoApprove, true);
  });
});

describe('Shell execution works on minimal (Alpine) hosts', () => {
  it('falls back to /bin/sh when zsh/bash are missing', async () => {
    const { resolveShellBinary } = await import('../src/tools/workspace-tools.js');
    assert.equal(resolveShellBinary((p) => p === '/bin/sh'), '/bin/sh');
    assert.equal(resolveShellBinary((p) => p === '/bin/bash' || p === '/bin/sh'), '/bin/bash');
    assert.equal(resolveShellBinary(() => true), '/bin/zsh');
    assert.equal(resolveShellBinary(() => false), '/bin/sh');
  });

  it('really executes a command and returns its output', async () => {
    const { executeWorkspaceShell } = await import('../src/tools/workspace-tools.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-exec-'));
    try {
      fs.writeFileSync(path.join(dir, 'a.txt'), 'hello world\n');
      const ok = await executeWorkspaceShell(dir, 'cat a.txt && echo done');
      assert.equal(ok.exitCode, 0);
      assert.equal(ok.stdout, 'hello world\ndone');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('explains WHY a command failed instead of a bare exit code', async () => {
    const { executeWorkspaceShell } = await import('../src/tools/workspace-tools.js');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ao-exec-'));
    try {
      const res = await executeWorkspaceShell(dir, 'definitely-not-a-real-binary-xyz');
      assert.notEqual(res.exitCode, 0);
      assert.ok(res.stderr.length > 0, 'stderr must never be empty on failure');

      const silent = await executeWorkspaceShell(dir, 'exit 3');
      assert.equal(silent.exitCode, 3);
      assert.ok(silent.stderr.includes('exitCode=3'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
