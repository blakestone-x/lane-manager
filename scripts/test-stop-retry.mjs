// Drive the compiled terminal app and inventory; no SDK session can start.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('plain quit refuses an unsaved stop until exact-ID retry succeeds', t => replay(t, 'repair'));
test('deliberate discard can reopen a lane whose stop was never saved', t => replay(t, 'discard'));
test('plain quit cannot leave while an explicit stop is still saving', t => replay(t, 'inflight'));

async function replay(t, mode) {
  const home = mkdtempSync(join(tmpdir(), 'lm-stop-retry-'));
  const dir = join(home, '.lane-manager', 'lanes');
  const stopDir = join(dir, '.stopped');
  const trace = join(home, 'worker-trace');
  const release = join(home, 'release-stop');
  const preload = join(home, 'offline-terminal.mjs');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const env = { HOME: home, USERPROFILE: home, TERM: 'xterm' };
  const a = JSON.stringify({ config: { id: 'a', name: 'review', cwd: home } });
  const b = JSON.stringify({ config: { id: 'b', name: 'review', cwd: home } });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.json'), a);
  writeFileSync(join(dir, 'b.json'), b);
  writeFileSync(join(dir, 'copy.json'), a);
  writeFileSync(preload, `
    import { appendFileSync, existsSync, promises as fs } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    if (${mode === 'inflight'}) {
      const mkdir = fs.mkdir;
      fs.mkdir = async (path, options) => {
        if (String(path).startsWith(${JSON.stringify(stopDir + sep)})) {
          process.stdout.write('fixture-stop-held\\n');
          while (!existsSync(${JSON.stringify(release)})) await delay(15);
        }
        return mkdir(path, options);
      };
    }
    import { Lane } from ${JSON.stringify(new URL('../dist/lane.js', import.meta.url).href)};
    Lane.prototype.start = function () { appendFileSync(${JSON.stringify(trace)}, 'start:' + this.id + '\\n'); };
    Lane.prototype.kill = function () { appendFileSync(${JSON.stringify(trace)}, 'stop:' + this.id + '\\n'); };
    process.stdin.isTTY = true;
    process.stdin.setRawMode = enabled => {
      process.stdout.write(enabled ? 'fixture-raw-ready\\n' : 'fixture-raw-off\\n');
      return process.stdin;
    };
    process.stdin.ref ??= () => process.stdin;
    process.stdin.unref ??= () => process.stdin;
  `);

  async function terminal() {
    const child = spawn(process.execPath, ['--import', preload, cli], { cwd: home, env, stdio: 'pipe' });
    const closed = once(child, 'close');
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    });
    let output = '', stderr = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    async function seen(value, from = 0) {
      for (let i = 0; i < 200 && !output.slice(from).includes(value) && child.exitCode === null; i++) await delay(20);
      assert.ok(output.slice(from).includes(value), JSON.stringify({ value, exitCode: child.exitCode, rawOff: output.includes('fixture-raw-off'), output: output.slice(from).slice(-1700), stderr }));
    }
    await seen('fixture-raw-ready');
    return {
      async command(text, notice) {
        let from = output.length;
        child.stdin.write('/');
        await seen('ESC cancel', from);
        from = output.length;
        child.stdin.write(text);
        await seen('cmd › /' + text, from);
        from = output.length;
        child.stdin.write('\r');
        if (notice) await seen(notice, from);
      },
      async exit() {
        assert.deepEqual(await Promise.race([closed, delay(4000, null, { ref: false })]), [0, null], stderr);
      },
      seen,
    };
  }

  try {
    const app = await terminal();
    await app.seen('Restored 2 lane(s) from disk');
    if (mode === 'inflight') {
      await app.command('kill --id a', 'fixture-stop-held');
      await app.command('quit', 'Unsaved stop for 1 lane.');
      assert.equal(existsSync(stopDir), false);
      assert.equal(readFileSync(join(dir, 'a.json'), 'utf8'), a);
      writeFileSync(release, '');
      await app.seen('Killed a');
      assert.equal(existsSync(join(dir, 'a.json')), false);
      assert.equal(readFileSync(join(dir, 'b.json'), 'utf8'), b);
      await app.command('quit');
      await app.exit();
      return;
    }
    // Storage goes wrong after the session opened. A regular file blocks mkdir
    // regardless of the OS user running the test (unlike chmod under root).
    writeFileSync(stopDir, 'temporarily blocked');
    await app.command('kill --id a', 'retry /kill --id a before quitting');
    await app.command('kill --id a', 'Could not save the stop');
    assert.equal(readFileSync(join(dir, 'a.json'), 'utf8'), a);
    assert.equal(readFileSync(trace, 'utf8'), 'start:a\nstart:b\nstop:a\n');
    await app.command(mode === 'discard' ? 'exit' : 'quit', 'Unsaved stop for 1 lane.');
    assert.equal(readFileSync(join(dir, 'b.json'), 'utf8'), b);
    if (mode === 'discard') {
      await app.command('exit --discard');
      await app.exit();
      assert.equal(readFileSync(join(dir, 'a.json'), 'utf8'), a);
      assert.equal(readFileSync(join(dir, 'copy.json'), 'utf8'), a);
      assert.equal(readFileSync(stopDir, 'utf8'), 'temporarily blocked');
      rmSync(stopDir);
      const restarted = await terminal();
      await restarted.seen('Restored 2 lane(s) from disk');
      assert.equal(readFileSync(trace, 'utf8'), 'start:a\nstart:b\nstop:a\nstop:b\nstart:a\nstart:b\n');
      await restarted.command('exit');
      await restarted.exit();
      return;
    }
    rmSync(stopDir);
    // In-process restore must not restart the locally stopped lane.
    await app.command('restore', 'Restored 0 lane(s) from disk');
    assert.equal(readFileSync(trace, 'utf8'), 'start:a\nstart:b\nstop:a\n');

    await app.command('kill a', 'Lane not found: a'); // retry requires an exact ID option
    await app.command('kill --id never-opened', 'Lane not found: never-opened');
    assert.equal(existsSync(stopDir), false);
    await app.command('kill --id a', 'Saved stop for a');
    assert.equal(existsSync(join(dir, 'a.json')), false);
    assert.equal(readFileSync(join(dir, 'copy.json'), 'utf8'), a);
    assert.equal(readFileSync(join(dir, 'b.json'), 'utf8'), b);
    assert.equal(readFileSync(trace, 'utf8'), 'start:a\nstart:b\nstop:a\n');
    await app.command('kill --id a', 'Lane not found: a'); // already confirmed

    const listed = spawnSync(process.execPath, [cli, '--list', '--summary', '--json'], {
      cwd: home, env, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(listed.status, 0, listed.stderr);
    assert.equal(JSON.parse(listed.stdout).total, 1);

    await app.command('quit');
    await app.exit();
    const restarted = await terminal();
    await restarted.seen('Restored 1 lane(s) from disk');
    assert.equal(readFileSync(trace, 'utf8'), 'start:a\nstart:b\nstop:a\nstop:b\nstart:b\n');
    await restarted.command('quit');
    await restarted.exit();
  } finally {
    t.after(() => rmSync(home, { recursive: true, force: true }));
  }
}
