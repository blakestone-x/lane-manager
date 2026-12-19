// Start the compiled CLI with an isolated home and synthetic terminal streams.
// The only lane has a stub worker; no agent is started.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

for (const [action, exitCode] of [['SIGTERM', 143], ['SIGINT', 130], ['Ctrl+C', 0], ['/quit', 0], ['/exit --discard', 0]]) {
  const skip = process.platform === 'win32' && action.startsWith('SIG');
  test(`${action} exits the interactive CLI and restores terminal input mode`, { skip }, async t => {
    const home = mkdtempSync(join(tmpdir(), 'lm-signal-'));
    const preload = join(home, 'terminal.mjs');
    const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
    const dir = join(home, '.lane-manager', 'lanes');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ config: { id: 'a', name: 'fictional', cwd: home } }));
    const laneModule = new URL('../dist/lane.js', import.meta.url).href;
    writeFileSync(preload, `
      import { Lane } from ${JSON.stringify(laneModule)};
      Lane.prototype.start = function () {};
      Lane.prototype.kill = function () { process.stdout.write('test-worker-stop\\n'); };
      process.stdin.isTTY = true;
      process.stdin.setRawMode = enabled => {
        process.stdout.write(enabled ? 'test-raw-on\\n' : 'test-raw-off\\n');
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
    let output = '';
    let stderr = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    for (let i = 0; i < 100 && !output.includes('test-raw-on'); i++) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      await delay(20);
    }
    assert.match(output, /test-raw-on/, stderr);
    if (action.startsWith('SIG')) {
      assert.equal(child.kill(action), true);
    } else if (action === 'Ctrl+C') {
      child.stdin.write('\x03');
    } else {
      async function seen(marker, from) {
        for (let i = 0; i < 100 && !output.slice(from).includes(marker); i++) await delay(20);
        assert.ok(output.slice(from).includes(marker), output.slice(from).slice(-1200) + stderr);
      }
      async function command(text, result) {
        let from = output.length;
        child.stdin.write('/');
        await seen('ESC cancel', from);
        from = output.length;
        child.stdin.write(text.slice(1));
        await seen('cmd › ' + text, from);
        from = output.length;
        child.stdin.write('\r');
        if (result) await seen(result, from);
      }
      if (action.endsWith('--discard')) {
        await command('/send fictional synthetic pending input', 'Queued for fictional');
        await command('/quit', '1 input still queued');
        await command('/exit', '1 input still queued');
        await command('/exit --discrad', 'Usage: /exit [--discard]');
        assert.equal(child.exitCode, null);
      }
      await command(action);
    }
    const result = await Promise.race([closed, delay(2500, null, { ref: false })]);
    assert.deepEqual(result, [exitCode, null], `${action} failed to shut down the CLI: ${stderr}`);
    assert.match(output, /test-raw-off/, 'Ink left the terminal in raw mode');
    assert.equal(output.match(/test-worker-stop/g)?.length, 1, 'the synthetic worker was not stopped exactly once');
  });
}
