// Exercise the built TUI with a stub that never launches an SDK worker.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('failed /new startup leaves no pane or saved lane and allows retry', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-new-startup-'));
  const dir = join(home, '.lane-manager', 'lanes');
  const preload = join(home, 'offline-terminal.mjs');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const sessionModule = new URL('../dist/claude-session.js', import.meta.url).href;
  const env = { HOME: home, USERPROFILE: home, TERM: 'xterm' };
  writeFileSync(preload, `
    import { ClaudeSession } from ${JSON.stringify(sessionModule)};
    let attempts = 0;
    ClaudeSession.prototype.start = function () {
      if (attempts++ === 1) throw new Error('synthetic startup rejection');
      this.emit('event', { type: 'ready' });
    };
    ClaudeSession.prototype.shutdown = () => {};
    process.stdin.isTTY = true;
    process.stdin.setRawMode = enabled => {
      if (enabled) process.stdout.write('fixture-raw-ready\\n');
      return process.stdin;
    };
    process.stdin.ref ??= () => process.stdin;
    process.stdin.unref ??= () => process.stdin;
  `);

  const child = spawn(process.execPath, ['--import', preload, cli, '--no-restore'], {
    cwd: home, env, stdio: 'pipe',
  });
  const closed = once(child, 'close');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
    rmSync(home, { recursive: true, force: true });
  });
  let output = '', stderr = '';
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  async function seen(value, from = 0) {
    for (let i = 0; i < 125 && !output.slice(from).includes(value); i++) {
      if (child.exitCode !== null) break;
      await delay(20);
    }
    assert.ok(output.slice(from).includes(value), JSON.stringify({ value, output: output.slice(from), stderr }));
  }
  async function command(text, result) {
    let from = output.length;
    child.stdin.write('/');
    await seen('ESC cancel', from);
    from = output.length;
    child.stdin.write(text);
    await seen('cmd › /' + text, from);
    from = output.length;
    child.stdin.write('\r');
    if (result) await seen(result, from);
    return from;
  }

  await seen('fixture-raw-ready');
  await command('new neighbor', 'Created lane "neighbor"');
  await command('new retry', 'synthetic startup rejection');
  const from = await command('list', '* neighbor');
  const liveList = output.slice(from);
  await command('new retry', 'Created lane "retry"');
  await command('quit');
  assert.deepEqual(await Promise.race([closed, delay(3000, null, { ref: false })]), [0, null], stderr);

  const listed = spawnSync(process.execPath, [cli, '--list', '--json'], {
    cwd: home, env, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).lanes.map(lane => lane.name), ['neighbor', 'retry']);
  assert.equal(readdirSync(dir).length, 2);
  assert.doesNotMatch(liveList, /retry\s+id=|starting/);
});
