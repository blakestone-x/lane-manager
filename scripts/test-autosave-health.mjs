// Drive the compiled terminal with isolated saves and an injected disk error.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('terminal warns until the same lane saves successfully after a disk error', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-autosave-health-'));
  const dir = join(home, '.lane-manager', 'lanes');
  const blocked = join(home, 'block-one-save');
  const saved = join(dir, 'sample.json');
  const neighbor = join(dir, 'neighbor.json');
  const preload = join(home, 'offline.mjs');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const session = new URL('../dist/claude-session.js', import.meta.url).href;
  mkdirSync(dir, { recursive: true });
  for (const id of ['sample', 'neighbor']) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ config: { id, name: id, cwd: home } }));
  }
  writeFileSync(preload, `
    import { existsSync, promises as fs } from 'node:fs';
    import { ClaudeSession } from ${JSON.stringify(session)};
    ClaudeSession.prototype.start = function () { this.emit('event', { type: 'ready' }); };
    ClaudeSession.prototype.isReady = () => true;
    ClaudeSession.prototype.isRunning = () => false;
    ClaudeSession.prototype.sendUserMessage = () => {};
    ClaudeSession.prototype.shutdown = () => {};
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === ${JSON.stringify(saved)} && existsSync(${JSON.stringify(blocked)})) {
        throw Object.assign(new Error('raw synthetic storage detail'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    };
    process.stdin.isTTY = true;
    process.stdin.setRawMode = enabled => {
      if (enabled) process.stdout.write('fixture-raw-ready\\n');
      return process.stdin;
    };
    process.stdin.ref ??= () => process.stdin;
    process.stdin.unref ??= () => process.stdin;
  `);
  const child = spawn(process.execPath, ['--import', preload, cli], {
    cwd: home, env: { HOME: home, USERPROFILE: home, TERM: 'xterm' }, stdio: 'pipe',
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
  async function until(check, description) {
    for (let i = 0; i < 100 && !check(); i++) await delay(20);
    assert.ok(check(), description + '\n' + output.slice(-1300) + stderr);
  }
  const seen = (value, from = 0) => until(() => output.slice(from).includes(value), value);
  async function command(value, result) {
    let from = output.length;
    child.stdin.write('/');
    await seen('ESC cancel', from);
    from = output.length;
    child.stdin.write(value);
    await seen('cmd › /' + value, from);
    from = output.length;
    child.stdin.write('\r');
    if (result) await seen(result, from);
    return from;
  }

  await seen('fixture-raw-ready');
  await command('send sample first sample input', 'Sent to sample');
  await until(() => readFileSync(saved, 'utf8').includes('first sample input'), 'baseline save did not commit');
  const bytes = readFileSync(saved);
  writeFileSync(blocked, 'fixture');
  let from = await command('send sample blocked sample input', 'Sent to sample');
  const warning = 'Autosave failed for 1 lane(s). Saved history may be stale.';
  await seen(warning, from);
  assert.deepEqual(readFileSync(saved), bytes);
  assert.doesNotMatch(output + stderr, /raw synthetic storage detail/);

  from = await command('send neighbor successful neighbor input', 'Sent to neighbor');
  await until(() => readFileSync(neighbor, 'utf8').includes('successful neighbor input'), 'neighbor save did not commit');
  await seen(warning, from);
  from = await command('status', 'tokens:');
  await seen(warning, from);

  rmSync(blocked);
  await command('send sample repaired sample input', 'Sent to sample');
  await until(() => readFileSync(saved, 'utf8').includes('repaired sample input'), 'sample recovery save did not commit');
  assert.match(readFileSync(saved, 'utf8'), /blocked sample input/);
  await until(() => !output.split('Lane Manager').at(-1).includes(warning), 'warning was not cleared');
  await command('quit');
  assert.deepEqual(await Promise.race([closed, delay(3000, null, { ref: false })]), [0, null], stderr);
});
