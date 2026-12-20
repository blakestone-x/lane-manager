// Drive the compiled terminal app and inventory; no SDK session can start.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('retrying a locally stopped lane after storage repair excludes it from the next start', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-stop-retry-'));
  const dir = join(home, '.lane-manager', 'lanes');
  const stopDir = join(dir, '.stopped');
  const trace = join(home, 'worker-trace');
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
    import { appendFileSync } from 'node:fs';
    import { Lane } from ${JSON.stringify(new URL('../dist/lane.js', import.meta.url).href)};
    Lane.prototype.start = function () { appendFileSync(${JSON.stringify(trace)}, 'start:' + this.id + '\\n'); };
    Lane.prototype.kill = function () { appendFileSync(${JSON.stringify(trace)}, 'stop:' + this.id + '\\n'); };
    process.stdin.isTTY = true;
    process.stdin.setRawMode = enabled => {
      if (enabled) process.stdout.write('fixture-raw-ready\\n');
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
      assert.ok(output.slice(from).includes(value), JSON.stringify({ value, output: output.slice(from).slice(-1700), stderr }));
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
    // Storage goes wrong after the session opened. A regular file blocks mkdir
    // regardless of the OS user running the test (unlike chmod under root).
    writeFileSync(stopDir, 'temporarily blocked');
    await app.command('kill --id a', 'retry /kill --id a before quitting');
    await app.command('kill --id a', 'Could not save the stop');
    assert.equal(readFileSync(join(dir, 'a.json'), 'utf8'), a);
    assert.equal(readFileSync(trace, 'utf8'), 'start:a\nstart:b\nstop:a\n');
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
});
