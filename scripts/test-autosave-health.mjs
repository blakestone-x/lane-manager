// Drive the compiled terminal with isolated saves and an injected disk error.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

for (const choice of ['repair', 'discard']) test(`ordinary quit protects failed autosaves; explicit ${choice} keeps its intended behavior`, async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-autosave-health-'));
  const dir = join(home, '.lane-manager', 'lanes');
  const blocked = join(home, 'block-one-save');
  const held = join(home, 'hold-repair');
  const reached = join(home, 'repair-started');
  const failures = join(home, 'failed-attempts.txt');
  const saved = join(dir, 'sample.json');
  const neighbor = join(dir, 'neighbor.json');
  const preload = join(home, 'offline.mjs');
  const sends = join(home, 'admitted.txt');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const session = new URL('../dist/claude-session.js', import.meta.url).href;
  mkdirSync(dir, { recursive: true });
  for (const id of ['sample', 'neighbor']) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ config: { id, name: id, cwd: home } }));
  }
  writeFileSync(preload, `
    import { appendFileSync, existsSync, promises as fs, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    import { ClaudeSession } from ${JSON.stringify(session)};
    ClaudeSession.prototype.start = function () { this.emit('event', { type: 'ready' }); };
    ClaudeSession.prototype.isReady = () => true;
    ClaudeSession.prototype.isRunning = () => false;
    ClaudeSession.prototype.sendUserMessage = function (text) {
      appendFileSync(${JSON.stringify(sends)}, text + '\\n');
    };
    ClaudeSession.prototype.shutdown = () => {};
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === ${JSON.stringify(saved)} && existsSync(${JSON.stringify(blocked)})) {
        appendFileSync(${JSON.stringify(failures)}, 'failed\\n');
        throw Object.assign(new Error('raw synthetic storage detail'), { code: 'ENOSPC' });
      }
      if (to === ${JSON.stringify(saved)} && existsSync(${JSON.stringify(held)})) {
        writeFileSync(${JSON.stringify(reached)}, '');
        while (existsSync(${JSON.stringify(held)})) await delay(10);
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
    assert.ok(check(), description + ' (child exit: ' + child.exitCode + ')\n' + output.slice(-1300) + stderr);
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
  await command('focus sample', 'Switched to sample');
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

  if (choice === 'discard') {
    await command('focus neighbor', 'Switched to neighbor');
  }
  const quit = choice === 'repair' ? 'quit' : 'exit';
  const failureCount = () => readFileSync(failures, 'utf8').trim().split('\n').length;
  await until(() => failureCount() >= 2, 'both failed event-triggered saves were not attempted');
  const failuresBeforeQuit = failureCount();
  await command(quit, 'Unsaved history in 1 lane');
  assert.equal(failureCount(), failuresBeforeQuit + 1, 'one quit must retry the failing lane exactly once');
  assert.deepEqual(readFileSync(saved), bytes);
  assert.equal(child.exitCode, null);
  assert.doesNotMatch(output + stderr, /raw synthetic storage detail/);

  if (choice === 'repair') {
    rmSync(blocked);
    writeFileSync(held, '');
    await command(quit);
    await until(() => existsSync(reached), 'graceful quit did not retry the held snapshot');
    assert.equal(child.exitCode, null);
    assert.deepEqual(readFileSync(saved), bytes);
    rmSync(held);
  } else {
    await command(quit + ' --discard');
  }
  assert.deepEqual(await Promise.race([closed, delay(3000, null, { ref: false })]), [0, null], stderr);
  assert.match(readFileSync(neighbor, 'utf8'), /successful neighbor input/);
  if (choice === 'repair') assert.match(readFileSync(saved, 'utf8'), /blocked sample input/);
  else assert.deepEqual(readFileSync(saved), bytes);
  assert.equal(failureCount(), failuresBeforeQuit + 1);
  assert.deepEqual(readFileSync(sends, 'utf8').trim().split('\n'),
    ['first sample input', 'blocked sample input', 'successful neighbor input']);
});
