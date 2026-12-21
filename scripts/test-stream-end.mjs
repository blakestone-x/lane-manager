// Real built terminal + session reader, with the SDK query replaced by an inert iterable.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const interrupted = 'Session ended before this turn finished. Lane Manager did not resend the input.';

async function terminal(t) {
  const home = mkdtempSync(join(tmpdir(), 'lm-stream-end-'));
  const dir = join(home, '.lane-manager', 'lanes');
  const saved = join(dir, 'rehearsal.json');
  const trace = join(home, 'admitted.txt');
  const stopping = join(home, 'shutdown-started');
  const preload = join(home, 'offline-reader.mjs');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const adapter = new URL('../dist/claude-session.js', import.meta.url).href;
  mkdirSync(dir, { recursive: true });
  writeFileSync(saved, JSON.stringify({ config: { id: 'rehearsal', name: 'rehearsal', cwd: home } }));
  writeFileSync(preload, `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    import { ClaudeSession } from ${JSON.stringify(adapter)};
    const send = ClaudeSession.prototype.sendUserMessage;
    const shutdown = ClaudeSession.prototype.shutdown;
    let attempt = 0;
    ClaudeSession.prototype.start = function () {
      const end = ${JSON.stringify(join(home, 'end-'))} + (++attempt);
      const query = {
        async *[Symbol.asyncIterator]() {
          while (!existsSync(end)) await delay(10, null, { ref: false });
          const mode = readFileSync(end, 'utf8');
          if (mode === 'throw') throw new Error('Fictional reader could not continue');
          if (mode === 'complete') yield { type: 'result', subtype: 'success' };
        },
        interrupt: async () => {},
        close: () => {},
      };
      this.q = query;
      this.ready = true;
      this.emit('event', { type: 'ready' });
      void this.readLoop(query);
    };
    ClaudeSession.prototype.sendUserMessage = function (input) {
      send.call(this, input);
      appendFileSync(${JSON.stringify(trace)}, input + '\\n');
    };
    ClaudeSession.prototype.shutdown = function () {
      shutdown.call(this);
      writeFileSync(${JSON.stringify(stopping)}, '');
    };
    process.stdin.isTTY = true;
    process.stdin.setRawMode = enabled => {
      if (enabled) process.stdout.write('fixture-reader-ready\\n');
      return process.stdin;
    };
    process.stdin.ref ??= () => process.stdin;
    process.stdin.unref ??= () => process.stdin;
    process.stdout.columns = 110;
    process.stdout.rows = 32;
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
  async function waitFor(check, label) {
    for (let i = 0; i < 140; i++) {
      if (check()) return;
      if (child.exitCode !== null) break;
      await delay(20);
    }
    assert.ok(check(), JSON.stringify({ label, output: output.slice(-2500), stderr }));
  }
  async function seen(value, from = 0) {
    await waitFor(() => output.slice(from).includes(value), value);
  }
  async function submit(value, notice) {
    const typedFrom = output.length;
    child.stdin.write(value);
    await seen('› ' + value, typedFrom);
    const submittedFrom = output.length;
    child.stdin.write('\r');
    await seen(notice, submittedFrom);
  }
  async function command(value, notice) {
    const from = output.length;
    child.stdin.write('/');
    await seen('ESC cancel', from);
    const typedFrom = output.length;
    child.stdin.write(value);
    await seen('cmd › /' + value, typedFrom);
    const submittedFrom = output.length;
    child.stdin.write('\r');
    if (notice) await seen(notice, submittedFrom);
  }
  function finish(attempt, mode) {
    const from = output.length;
    const flag = join(home, 'end-' + attempt);
    writeFileSync(flag + '.tmp', mode, 'utf8');
    renameSync(flag + '.tmp', flag);
    return from;
  }
  function transcript() {
    return (JSON.parse(readFileSync(saved, 'utf8')).messages ?? []).map(({ content }) => content);
  }
  async function exit() {
    assert.deepEqual(await Promise.race([closed, delay(3500, null, { ref: false })]), [0, null], stderr);
  }
  await seen('fixture-reader-ready');
  return { child, command, exit, finish, seen, submit, transcript, waitFor,
    startShutdown: () => existsSync(stopping), accepted: () => readFileSync(trace, 'utf8') };
}

test('end-of-stream during a pending turn explains the interruption and never resends it', async t => {
  const ui = await terminal(t);
  await ui.submit('in-progress fixture', 'running:1');
  await ui.command('send rehearsal queued fixture', 'Queued for rehearsal');
  const from = ui.finish(1, 'eof');
  await ui.seen('error:1', from);
  await ui.seen(interrupted, from);
  assert.equal(ui.accepted(), 'in-progress fixture\n');
  await ui.waitFor(() => ui.transcript().includes(interrupted), 'saved interruption');
  assert.deepEqual(ui.transcript(), ['in-progress fixture', 'queued fixture', interrupted]);
  await ui.command('resume rehearsal', 'Resumed rehearsal');
  assert.equal(ui.accepted(), 'in-progress fixture\nqueued fixture\n');
  const clean = ui.finish(2, 'complete');
  await ui.seen('error:1', clean);
  await ui.command('quit');
  await ui.exit();
  assert.deepEqual(ui.transcript(), ['in-progress fixture', 'queued fixture', interrupted]);
});

test('reader error keeps its original diagnosis without a second EOF interruption', async t => {
  const ui = await terminal(t);
  await ui.submit('throwing fixture', 'running:1');
  const from = ui.finish(1, 'throw');
  await ui.seen('ERROR: Fictional reader could not continue', from);
  await ui.command('quit');
  await ui.exit();
  assert.deepEqual(ui.transcript(), ['throwing fixture', 'ERROR: Fictional reader could not continue']);
});

test('explicit shutdown while a turn is pending does not record stream interruption', async t => {
  const ui = await terminal(t);
  await ui.submit('user opted to quit', 'running:1');
  // Test actual /quit handling; release the reader once the real adapter closes input.
  await ui.command('quit');
  await ui.waitFor(ui.startShutdown, 'session shutdown');
  ui.finish(1, 'eof');
  await ui.exit();
  assert.deepEqual(ui.transcript(), ['user opted to quit']);
});
