// Exercise real restore and command routing without starting SDK sessions.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

test('pause and resume target the focused pane when restored names repeat', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-focus-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  process.env.HOME = process.env.USERPROFILE = home;
  const dir = join(home, '.lane-manager', 'lanes');
  mkdirSync(dir, { recursive: true });
  for (const [id, name] of [['a', 'review'], ['b', 'review'], ['c', 'docs'], ['d', 'a']]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ config: { id, name, cwd: join(home, id) } }));
  }
  const { handleCommand } = await import('../dist/commands/handler.js');
  const { Lane } = await import('../dist/lane.js');
  const { LaneManager } = await import('../dist/lane-manager.js');
  t.mock.method(Lane.prototype, 'start', () => {});
  const calls = [];
  for (const command of ['pause', 'resume']) {
    t.mock.method(Lane.prototype, command, function () { calls.push([command, this.id]); });
  }

  const manager = new LaneManager();
  const run = input => handleCommand(input, manager);
  assert.equal((await run('/pause')).ok, false);
  assert.equal((await run('/resume')).ok, false);
  assert.equal(await manager.restoreAll(), 4);
  assert.equal(manager.setActiveLane('b'), true); // Tab changes focus by ID.
  for (const command of ['pause', 'resume']) {
    for (const ambiguous of ['review', 'a']) {
      const result = await run(`/${command} ${ambiguous}`);
      assert.equal(result.ok, false, `/${command} ${ambiguous}`);
      assert.ok(result.message.includes(`/${command} --id <id>`));
    }
    assert.equal((await run(`/${command} --id docs`)).ok, false, 'explicit IDs must not match a name');
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await run('/pause --id a'), { ok: true, message: 'Paused a' });
  assert.deepEqual(await run('/resume --id a'), { ok: true, message: 'Resumed a' });
  assert.deepEqual(await run('/pause'), { ok: true, message: 'Paused review' });
  assert.deepEqual(await run('/resume'), { ok: true, message: 'Resumed review' });
  assert.equal((await run('/pause docs')).ok, true);
  assert.equal((await run('/resume docs')).ok, true);
  assert.deepEqual(calls, [['pause', 'a'], ['resume', 'a'], ['pause', 'b'], ['resume', 'b'], ['pause', 'c'], ['resume', 'c']]);
});

test('malformed lane commands do not change focus, activity or restore all lanes', async () => {
  const { handleCommand } = await import('../dist/commands/handler.js');
  const calls = [];
  const manager = {
    listLanes: () => [{ id: 'a', name: 'api' }],
    setActiveLane: () => calls.push('switch'),
    pauseLane: () => calls.push('pause'),
    resumeLane: () => calls.push('resume'),
    restoreAll: () => calls.push('restore'),
  };
  for (const input of ['/switch api docs', '/focus api docs', '/switch --id', '/focus --id a b', '/pause api docs', '/resume api docs', '/pause --id', '/resume --id a b', '/restore api']) {
    const result = await handleCommand(input, manager);
    assert.equal(result.ok, false, input);
    assert.match(result.message, /Usage:/);
  }
  assert.deepEqual(calls, []);
  assert.equal((await handleCommand('/focus api', manager)).ok, true);
  assert.equal((await handleCommand('/restore ', manager)).ok, true);
  assert.deepEqual(calls, ['switch', 'restore']);
});

test('compiled CLI refuses ambiguous focus and selects an explicit ID', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-focus-cli-'));
  const dir = join(home, '.lane-manager', 'lanes');
  const preload = join(home, 'terminal.mjs');
  mkdirSync(dir, { recursive: true });
  for (const [id, name] of [['a', 'review'], ['b', 'review'], ['c', 'docs'], ['d', 'a']]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ config: { id, name, cwd: home } }));
  }
  writeFileSync(preload, `
    import { Lane } from ${JSON.stringify(new URL('../dist/lane.js', import.meta.url).href)};
    import { LaneManager } from ${JSON.stringify(new URL('../dist/lane-manager.js', import.meta.url).href)};
    Lane.prototype.start = function () {};
    Lane.prototype.kill = function () {};
    const focus = LaneManager.prototype.setActiveLane;
    LaneManager.prototype.setActiveLane = function (target) {
      const ok = focus.call(this, target);
      if (ok) process.stdout.write('test-focus:' + this.getActiveLane().id + '\\n');
      return ok;
    };
    process.stdin.isTTY = true;
    process.stdin.setRawMode = enabled => {
      if (enabled) process.stdout.write('test-ready\\n');
      return process.stdin;
    };
    process.stdin.ref ??= () => process.stdin;
    process.stdin.unref ??= () => process.stdin;
  `);
  const child = spawn(process.execPath, ['--import', preload, fileURLToPath(new URL('../dist/index.js', import.meta.url))], {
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
  async function seen(marker, from = 0) {
    for (let i = 0; i < 150 && !output.slice(from).includes(marker) && child.exitCode === null; i++) await delay(20);
    assert.ok(output.slice(from).includes(marker), JSON.stringify({ marker, output: output.slice(from).slice(-1800), stderr }));
  }
  async function command(text, notice) {
    let from = output.length;
    child.stdin.write('/');
    await seen('ESC cancel', from);
    from = output.length;
    child.stdin.write(text.slice(1));
    await seen('cmd › ' + text, from);
    from = output.length;
    child.stdin.write('\r');
    if (notice) await seen(notice, from);
    return output.slice(from);
  }
  await seen('test-ready');
  assert.match(await command('/switch docs', 'Switched to docs'), /test-focus:c/);
  assert.doesNotMatch(await command('/switch review', 'Ambiguous lane'), /test-focus:/);
  assert.doesNotMatch(await command('/focus a', 'Ambiguous lane'), /test-focus:/);
  assert.doesNotMatch(await command('/focus --id docs', 'Lane not found: docs'), /test-focus:/);
  assert.match(await command('/focus --id b', 'Switched to b'), /test-focus:b/);
  assert.match(await command('/switch --id a', 'Switched to a'), /test-focus:a/);
  await command('/quit');
  assert.deepEqual(await Promise.race([closed, delay(3000, null, { ref: false })]), [0, null]);
});
