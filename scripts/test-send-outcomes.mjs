// Drive the built TUI with synthetic input streams. The session never starts an SDK worker.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('terminal reports send and bridge outcomes, retries restarts, and retains rejected drafts', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-send-outcomes-'));
  const preload = join(home, 'offline-terminal.mjs');
  const trace = join(home, 'sent.txt');
  const starts = join(home, 'attempted-starts.txt');
  const rejected = join(home, 'rejected.txt');
  const closeSignal = join(home, 'allow-offline-exit');
  const turnSignal = join(home, 'finish-offline-turn');
  const interrupts = join(home, 'interrupts.txt');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const sessionModule = new URL('../dist/claude-session.js', import.meta.url).href;
  const dir = join(home, '.lane-manager', 'lanes');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'docs.json'), JSON.stringify({
    config: { id: 'd', name: 'docs', cwd: home },
  }));
  writeFileSync(preload, `
    import { appendFileSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
    import { ClaudeSession } from ${JSON.stringify(sessionModule)};
    let rejectNextStart = false;
    let paneAttempts = 0;
    let slashAttempts = 0;
    ClaudeSession.prototype.start = function () {
      appendFileSync(${JSON.stringify(starts)}, 'start\\n');
      if (rejectNextStart) {
        rejectNextStart = false;
        throw new Error('synthetic internal launch detail');
      }
      this.fixtureStarted = true;
      this.emit('event', { type: 'ready' });
    };
    ClaudeSession.prototype.isReady = function () { return this.fixtureStarted === true; };
    ClaudeSession.prototype.isRunning = function () { return this.fixtureBusy === true; };
    ClaudeSession.prototype.shutdown = () => {};
    ClaudeSession.prototype.interrupt = () => appendFileSync(${JSON.stringify(interrupts)}, 'interrupt\\n');
    ClaudeSession.prototype.sendUserMessage = function (message) {
      if (message.endsWith('reject bridge fixture')) {
        appendFileSync(${JSON.stringify(rejected)}, 'bridge rejected\\n');
        throw new Error('synthetic bridge detail');
      }
      if (message.startsWith('(Context bridge') && this.options.cwd !== ${JSON.stringify(home)}) {
        throw new Error('bridge routed to the wrong fixture');
      }
      if (message === 'reject FIFO fixture') {
        appendFileSync(${JSON.stringify(rejected)}, 'rejected\\n');
        throw new Error('offline queue rejection');
      }
      if (message === 'reject fixture' ||
          (message === 'pane draft fixture' && paneAttempts++ === 0) ||
          (message === '/tmp/retry-rehearsal.txt' && slashAttempts++ === 0)) {
        throw new Error('offline session rejected');
      }
      appendFileSync(${JSON.stringify(trace)}, message + '\\n');
      if (message === 'earlier queued fixture') {
        this.fixtureBusy = true;
        setTimeout(() => {
          this.fixtureBusy = false;
          this.emit('event', { type: 'turn_complete', usage: {
            input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0,
          } });
        }, 120);
      }
      if (message === 'controlled turn fixture' || message === 'first held fixture') {
        this.fixtureBusy = true;
        const finishTurn = setInterval(() => {
          if (!existsSync(${JSON.stringify(turnSignal)})) return;
          const result = readFileSync(${JSON.stringify(turnSignal)}, 'utf8');
          unlinkSync(${JSON.stringify(turnSignal)});
          clearInterval(finishTurn);
          this.fixtureBusy = false;
          this.emit('event', { type: 'turn_complete', error: result === 'error' ? 'error_during_execution' : undefined,
            usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 } });
        }, 10);
      }
      if (message === 'hold before admission fixture') {
        this.fixtureBusy = true;
        const pendingExit = setInterval(() => {
          if (!existsSync(${JSON.stringify(closeSignal)})) return;
          clearInterval(pendingExit);
          rejectNextStart = true;
          this.emit('event', { type: 'exit', code: 1, signal: null });
        }, 10);
      }
      if (message === 'stop fixture' || message === 'stop before restart fixture') {
        rejectNextStart = message === 'stop before restart fixture';
        setTimeout(() => this.emit('event', { type: 'exit', code: 1, signal: null }), 0);
      }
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
    const matches = () => [value].flat().some(item => output.slice(from).includes(item));
    for (let i = 0; i < 100 && !matches(); i++) {
      if (child.exitCode !== null) break;
      await delay(20);
    }
    assert.ok(matches(), JSON.stringify({ value, output: output.slice(from).slice(-4000), stderr }));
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
  await command('pause docs', 'Paused docs');
  let from = await command('send docs queued fixture', 'Queued for docs');
  assert.ok(!output.slice(from).includes('Sent to docs'));
  assert.equal(existsSync(trace), false, 'A paused lane dispatched before resume');
  await command('resume docs', 'Resumed docs');
  assert.equal(readFileSync(trace, 'utf8'), 'queued fixture\n');
  await command('send --id d accepted fixture', 'Sent to d');
  from = await command('send docs reject fixture', 'Could not send to docs');
  assert.ok(!output.slice(from).includes('Sent to docs'));
  assert.equal(readFileSync(trace, 'utf8'), 'queued fixture\naccepted fixture\n');
  from = await command('send docs stop fixture', 'Sent to docs');
  await seen('error:1', from);
  await command('send docs reject fixture', 'Could not send to docs');
  assert.equal(readFileSync(trace, 'utf8'), 'queued fixture\naccepted fixture\nstop fixture\n');
  from = await command('send docs stop before restart fixture', 'Sent to docs');
  await seen('error:1', from);
  from = await command('resume docs', 'Could not resume the lane');
  assert.doesNotMatch(output.slice(from) + stderr, /synthetic internal launch detail/);
  assert.doesNotMatch(output.slice(from), /Resumed docs/);
  await seen('error:1', from);
  from = await command('list', '* docs');
  await seen('id=d [error', from);
  await command('resume --id d', 'Resumed d');
  await command('send docs accepted after restart', 'Sent to docs');
  assert.equal(readFileSync(trace, 'utf8'),
    'queued fixture\naccepted fixture\nstop fixture\nstop before restart fixture\naccepted after restart\n');
  from = output.length;
  child.stdin.write('pane draft fixture');
  await seen('› pane draft fixture', from);
  from = output.length;
  child.stdin.write('\r');
  await seen('error:1', from);
  await seen('› pane draft fixture', from);
  await seen('Draft kept', from);
  assert.doesNotMatch(readFileSync(trace, 'utf8'), /pane draft fixture/);
  from = output.length;
  child.stdin.write('\r'); // Retry without retyping.
  await seen('message this lane...', from);
  assert.equal(readFileSync(trace, 'utf8').split('\n').filter(line => line === 'pane draft fixture').length, 1);
  const oldTrace = readFileSync(trace, 'utf8');
  await command('pause docs', 'Paused docs');
  await command('send docs reject FIFO fixture', 'Queued for docs');
  await command('send docs earlier queued fixture', 'Queued for docs');
  await command('resume docs', 'Resumed docs');
  assert.equal(readFileSync(trace, 'utf8'), oldTrace);
  from = await command('send docs newer fixture');
  const fifoTrace = oldTrace + 'earlier queued fixture\nnewer fixture\n';
  for (let i = 0; i < 100 && !readFileSync(trace, 'utf8').includes('newer fixture\n'); i++) await delay(20);
  assert.equal(readFileSync(trace, 'utf8'), fifoTrace);
  await seen('Queued for docs', from);
  assert.equal(readFileSync(rejected, 'utf8'), 'rejected\n');
  await command('send docs hold before admission fixture', 'Sent to docs');
  await command('send docs prior queued fixture', 'Queued for docs');
  from = output.length;
  writeFileSync(closeSignal, '');
  await seen('error:1', from);
  from = await command('send docs failed admission fixture', ['Could not send to docs', 'synthetic internal launch detail']);
  const failureNotice = output.slice(from);
  await command('resume --id d', 'Resumed d');
  const resumedTrace = fifoTrace + 'hold before admission fixture\nprior queued fixture\n';
  assert.equal(readFileSync(trace, 'utf8'), resumedTrace);
  assert.match(failureNotice, /Could not send to docs/);
  assert.doesNotMatch(failureNotice, /synthetic internal launch detail/);
  await command('send docs post-recovery fixture', 'Sent to docs');
  assert.equal(readFileSync(trace, 'utf8'), resumedTrace + 'post-recovery fixture\n');
  let expectedTrace = resumedTrace + 'post-recovery fixture\n';
  await command('send docs controlled turn fixture', 'Sent to docs');
  expectedTrace += 'controlled turn fixture\n';
  await command('pause docs', 'Paused docs');
  from = await command('resume docs', 'Resumed docs');
  await seen('running:1', from);
  await command('send docs after controlled turn', 'Queued for docs');
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  writeFileSync(turnSignal + '.tmp', 'ok');
  renameSync(turnSignal + '.tmp', turnSignal);
  expectedTrace += 'after controlled turn\n';
  for (let i = 0; i < 100 && readFileSync(trace, 'utf8') !== expectedTrace; i++) await delay(20);
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);

  await command('send docs controlled turn fixture', 'Sent to docs');
  expectedTrace += 'controlled turn fixture\n';
  await command('pause docs', 'Paused docs');
  from = output.length;
  writeFileSync(turnSignal + '.tmp', 'error');
  renameSync(turnSignal + '.tmp', turnSignal);
  await seen('Turn ended: error_during_execution', from);
  await seen('paused:1', from);
  from = await command('resume docs', 'Resumed docs');
  await seen('idle:1', from);
  assert.equal(readFileSync(interrupts, 'utf8'), 'interrupt\ninterrupt\n');

  await command('send docs controlled turn fixture', 'Sent to docs');
  expectedTrace += 'controlled turn fixture\n';
  from = output.length;
  writeFileSync(turnSignal + '.tmp', 'error');
  renameSync(turnSignal + '.tmp', turnSignal);
  await seen('error:1', from); // Unpaused failures still surface as errors.
  mkdirSync(join(home, 'source-project'));
  await command('new source source-project', 'Created lane "source"');
  await command('pause docs', 'Paused docs');
  from = await command('bridge source docs queued bridge fixture', ['Queued bridge for docs', 'Bridged source']);
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  assert.match(output.slice(from), /Queued bridge for docs/);
  assert.doesNotMatch(output.slice(from), /Bridged source/);
  await command('resume docs', 'Resumed docs');
  expectedTrace += '(Context bridge from lane "source"): queued bridge fixture\n';
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);

  await command('bridge source docs accepted bridge fixture', 'Bridged source');
  expectedTrace += '(Context bridge from lane "source"): accepted bridge fixture\n';
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  from = await command('bridge source docs reject bridge fixture', 'Could not bridge to docs');
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  assert.doesNotMatch(output.slice(from) + stderr, /synthetic bridge detail/);
  await command('resume docs', 'Resumed docs');
  assert.equal(readFileSync(rejected, 'utf8'), 'rejected\nbridge rejected\n');
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  await command('kill docs', 'Killed docs');
  from = await command('send docs stopped fixture', 'Lane not found: docs');
  assert.ok(!output.slice(from).includes('Queued for docs'));
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  // Terminal delivers a paste as one chunk. A slash-prefixed draft
  // stays in the visible pane, so Enter should send, not run a command.
  for (const draft of ['/tmp/rehearsal.txt', '/status']) {
    from = output.length;
    child.stdin.write(draft);
    await seen('› ' + draft, from);
    assert.doesNotMatch(output.slice(from), /cmd ›/);
    from = output.length;
    child.stdin.write('\r');
    await seen('message this lane...', from);
    expectedTrace += draft + '\n';
    assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
    assert.doesNotMatch(output.slice(from), /Unknown command/);
  }
  const retryDraft = '/tmp/retry-rehearsal.txt';
  from = output.length;
  child.stdin.write(retryDraft);
  await seen('› ' + retryDraft, from);
  from = output.length;
  child.stdin.write('\r');
  await seen('Draft kept', from);
  assert.match(output.slice(from), /› \/tmp\/retry-rehearsal\.txt/);
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  from = output.length;
  child.stdin.write('\r');
  await seen('message this lane...', from);
  expectedTrace += retryDraft + '\n';
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);

  // Opening the command bar explicitly still runs the same local command.
  await command('status', 'tokens: in=');
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  // An explicit pause also holds work locally when the session has exited.
  from = await command('send source stop fixture', 'Sent to source');
  await seen('error:1', from);
  expectedTrace += 'stop fixture\n';
  await command('pause source', 'Paused source');
  const beforePauseSend = readFileSync(starts, 'utf8');
  from = await command('send source wait for resume fixture', 'Queued for source');
  assert.equal(readFileSync(starts, 'utf8'), beforePauseSend, 'Sending while paused restarted an exited session');
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  await seen('paused:1', from);
  await command('quit', '1 input still queued.');
  await command('resume source', 'Resumed source');
  assert.equal(readFileSync(starts, 'utf8'), beforePauseSend + 'start\n');
  expectedTrace += 'wait for resume fixture\n';
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);

  // An explicitly attempted restart can fail; sending again must not reopen
  // the paused gate or overtake input already waiting for the next resume.
  from = await command('send source stop before restart fixture', 'Sent to source');
  await seen('error:1', from);
  expectedTrace += 'stop before restart fixture\n';
  await command('pause source', 'Paused source');
  const beforeFailedResume = readFileSync(starts, 'utf8');
  await command('send source first held fixture', 'Queued for source');
  from = await command('resume source', 'Could not resume the lane');
  await seen('error:1', from);
  await command('send source second held fixture', 'Queued for source');
  assert.equal(readFileSync(starts, 'utf8'), beforeFailedResume + 'start\n');
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  await command('quit', '2 inputs still queued.');
  await command('resume source', 'Resumed source');
  assert.equal(readFileSync(starts, 'utf8'), beforeFailedResume + 'start\nstart\n');
  expectedTrace += 'first held fixture\n';
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  writeFileSync(turnSignal + '.tmp', 'ok');
  renameSync(turnSignal + '.tmp', turnSignal);
  expectedTrace += 'second held fixture\n';
  for (let i = 0; i < 100 && readFileSync(trace, 'utf8') !== expectedTrace; i++) await delay(20);
  assert.equal(readFileSync(trace, 'utf8'), expectedTrace);
  await command('quit');
  assert.deepEqual(await Promise.race([closed, delay(2500, null, { ref: false })]), [0, null], stderr);
});
