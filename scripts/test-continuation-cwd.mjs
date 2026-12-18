// Drive the built terminal with synthetic projects and a session stub, not the SDK.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('relative lane directories survive listing and restore from other folders', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-continuation-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const original = join(home, 'origin');
  const other = join(home, 'other');
  const inspection = join(home, 'inspection');
  const expected = { notes: join(original, 'project notes'), review: join(original, 'reviews') };
  for (const dir of [...Object.values(expected), join(other, 'project notes'), join(other, 'reviews'),
    inspection, join(home, '.lane-manager')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, '.lane-manager', 'templates.json'), JSON.stringify([{ name: 'review-template', cwd: 'reviews' }]));

  const preload = join(home, 'offline-terminal.mjs');
  const trace = join(home, 'session-starts.jsonl');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const sessionModule = new URL('../dist/claude-session.js', import.meta.url).href;
  const env = { HOME: home, USERPROFILE: home, TERM: 'xterm' };
  const run = (cwd, ...args) => spawnSync(process.execPath, [cli, ...args],
    { cwd, env, encoding: 'utf8', timeout: 5000 });
  const template = run(original, '--check-template', 'review-template', '--json');
  assert.equal(template.status, 0, template.stderr);
  assert.deepEqual(JSON.parse(template.stdout), { cwd: expected.review, hasPrompt: false });
  writeFileSync(preload, `
    import { appendFileSync } from 'node:fs';
    import { resolve } from 'node:path';
    import { ClaudeSession } from ${JSON.stringify(sessionModule)};
    ClaudeSession.prototype.start = function () {
      appendFileSync(${JSON.stringify(trace)}, JSON.stringify(resolve(this.options.cwd)) + '\\n');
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

  async function terminal(cwd, args, exercise) {
    const child = spawn(process.execPath, ['--import', preload, cli, ...args], { cwd, env, stdio: 'pipe' });
    const closed = once(child, 'close');
    let output = '', stderr = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    async function seen(value, from = 0) {
      for (let attempt = 0; attempt < 125 && !output.slice(from).includes(value); attempt++) {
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
    }

    try {
      await seen('fixture-raw-ready');
      await exercise(command, seen);
      await command('quit');
      assert.deepEqual(await Promise.race([closed, delay(3000, null, { ref: false })]), [0, null], stderr);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
    }
  }

  await terminal(original, ['--no-restore'], async command => {
    await command('new notes "project notes"', 'Created lane "notes"');
    await command('new review --template review-template', 'Created lane "review"');
  });
  const output = run(inspection, '--list', '--json', '--check-cwd');
  await terminal(other, [], async (_command, seen) => {
    await seen('Restored 2 lane(s) from disk');
  });

  const starts = readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  const planned = JSON.parse(output.stdout);
  assert.deepEqual({ starts, planned: planned.lanes.map(({ name, cwd, cwdStatus }) => [name, cwd, cwdStatus]) }, {
    starts: [expected.notes, expected.review, expected.notes, expected.review],
    planned: [['notes', expected.notes, 'directory'], ['review', expected.review, 'directory']],
  });
  assert.equal(output.status, 0, output.stderr);
  assert.equal(planned.skipped, 0);
});
