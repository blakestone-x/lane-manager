// Drive the built terminal app with isolated storage and a no-provider Lane.start stub.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

for (const healthy of [true, false]) {
  test(`startup reports unreadable/invalid saves alongside ${healthy ? 'the healthy restore' : 'zero restored'}`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'lm-restore-notice-'));
    const dir = join(home, '.lane-manager', 'lanes');
    const damaged = join(dir, 'private-invalid-synthetic.json');
    const unreadable = join(dir, 'private-unreadable-synthetic.json');
    const trace = join(home, 'fixture-starts.txt');
    const preload = join(home, 'offline-terminal.mjs');
    const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
    const laneModule = new URL('../dist/lane.js', import.meta.url).href;
    const saved = (id, name) => JSON.stringify({ config: { id, name, cwd: home } });
    mkdirSync(unreadable, { recursive: true });
    writeFileSync(damaged, '{synthetic broken save');
    if (healthy) {
      writeFileSync(join(dir, 'a.json'), saved('a', 'fictional'));
      writeFileSync(join(dir, 'copy.json'), saved('a', 'fictional'));
      writeFileSync(join(dir, 'stopped-copy.json'), saved('stop', 'stopped'));
      const stopped = createHash('sha256').update(JSON.stringify('stop')).digest('hex');
      mkdirSync(join(dir, '.stopped', stopped), { recursive: true });
    }
    writeFileSync(preload, `
      import { appendFileSync } from 'node:fs';
      import { Lane } from ${JSON.stringify(laneModule)};
      Lane.prototype.start = function () {
        appendFileSync(${JSON.stringify(trace)}, this.id + '\\n');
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
    async function seen(value, from = 0) {
      for (let i = 0; i < 100 && !output.slice(from).includes(value); i++) {
        if (child.exitCode !== null) break;
        await delay(20);
      }
      assert.ok(output.slice(from).includes(value),
        `Did not see ${value}. Notices: ${output.split('\n').filter(line => /Restor|Skip|no lanes/i.test(line))}. ${stderr}`);
    }
    async function command(text) {
      let from = output.length;
      child.stdin.write('/');
      await seen('ESC cancel', from);
      from = output.length;
      child.stdin.write(text);
      await seen('cmd › /' + text, from);
      from = output.length;
      child.stdin.write('\r');
      return from;
    }

    await seen('fixture-raw-ready');
    const warning = 'Skipped 2 unreadable or invalid save file(s).';
    await seen(`Restored ${healthy ? 1 : 0} lane(s) from disk`);
    await seen(warning);
    assert.ok(!output.includes('private-invalid-synthetic') && !output.includes('private-unreadable-synthetic'));
    assert.equal(readFileSync(damaged, 'utf8'), '{synthetic broken save');
    if (healthy) {
      assert.equal(readFileSync(trace, 'utf8'), 'a\n');
      let from = await command('restore');
      await seen('Restored 0 lane(s) from disk', from);
      await seen(warning, from);
      assert.equal(readFileSync(trace, 'utf8'), 'a\n');

      // Repair the fixture with a valid save. The running lane, backup and
      // stopped record should not be relaunched or counted as broken saves.
      writeFileSync(damaged, saved('repaired', 'repair fixture'));
      rmdirSync(unreadable);
      from = output.length;
      child.stdin.write('\x1b');
      await seen('Tab switch', from);
      from = await command('restore');
      await seen('Restored 1 lane(s) from disk', from);
      assert.ok(!output.slice(from).includes('Skipped'));
      assert.equal(readFileSync(trace, 'utf8'), 'a\nrepaired\n');
      assert.equal(readFileSync(join(dir, 'a.json'), 'utf8'), saved('a', 'fictional'));
      assert.equal(readFileSync(join(dir, 'copy.json'), 'utf8'), saved('a', 'fictional'));
      assert.equal(readFileSync(damaged, 'utf8'), saved('repaired', 'repair fixture'));
    } else {
      assert.equal(existsSync(trace), false);
    }
    await command('quit');
    assert.deepEqual(await Promise.race([closed, delay(2500, null, { ref: false })]), [0, null], stderr);
  });
}
