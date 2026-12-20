import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { readRateLimit, summarizeLimits } from '../dist/rate-limit.js';

test('unknown or invalid SDK data stays local and never implies readiness', () => {
  assert.equal(readRateLimit({ status: 'arbitrary provider text' }), null);
  const signal = readRateLimit({
    status: 'rejected', rateLimitType: 'private-identifier', resetsAt: Date.now(), utilization: Infinity,
  });
  assert.deepEqual(signal, { status: 'rejected', bucket: null, resetMs: null, utilization: null });
  assert.match(summarizeLimits([signal], Date.now(), 2), /scope unknown.*2 queued; reset unknown; usage unknown/);
  const stale = { ...signal, resetMs: 100, utilization: 0 };
  assert.match(summarizeLimits([stale], 101, 2), /stale rejected.*2 queued; reset elapsed; readiness unknown; 0% used/);
});

test('compiled CLI keeps a rate-limit notice lane-local and preserves queued work', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-rate-limit-'));
  const dir = join(home, '.lane-manager', 'lanes');
  const preload = join(home, 'offline.mjs');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const session = new URL('../dist/claude-session.js', import.meta.url).href;
  mkdirSync(dir, { recursive: true });
  for (const id of ['sample', 'neighbor']) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ config: { id, name: id, cwd: home } }));
  }
  writeFileSync(preload, `
    import { ClaudeSession } from ${JSON.stringify(session)};
    ClaudeSession.prototype.start = function () { this.emit('event', { type: 'ready' }); };
    ClaudeSession.prototype.isReady = () => true;
    ClaudeSession.prototype.isRunning = function () { return !!this.fixtureRunning; };
    ClaudeSession.prototype.sendUserMessage = function () {
      process.stdout.write('fixture-dispatch\\n');
      this.fixtureRunning = true;
      const emit = rate_limit_info => this.handleMessage({type:'rate_limit_event',rate_limit_info,session_id:'DO_NOT_PRINT'});
      emit({status:'allowed_warning',rateLimitType:'five_hour'});
      setTimeout(() => {
        const limit = {status:'rejected',rateLimitType:'five_hour',resetsAt:Math.ceil(Date.now()/1000)+2};
        emit(limit);
        emit(limit);
        emit({status:'allowed',rateLimitType:'seven_day'});
        emit({status:'allowed'});
      }, 1200);
    };
    ClaudeSession.prototype.shutdown = () => {};
    process.stdout.columns = 74;
    process.stdout.rows = 24;
    process.stdin.isTTY = true;
    process.stdin.setRawMode = enabled => {
      if (enabled) process.stdout.write('fixture-ready\\n');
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
    for (let i = 0; i < 200 && !output.slice(from).includes(value); i++) await delay(20);
    assert.ok(output.slice(from).includes(value), value + '\n' + output.slice(-1800) + stderr);
  }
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

  await seen('fixture-ready');
  await command('focus sample', 'Switched to sample');
  const start = await command('send sample first', 'Sent to sample');
  await seen('Lane limit warning (5-hour)', start);
  await seen('0 queued; reset unknown; usage unknown', start);
  const queued = await command('send sample second', 'Queued for sample');
  await seen('Lane limit rejected (5-hour)', queued);
  await seen('1 queued', queued);
  await seen('Lane limit stale rejected (5-hour): 1 queued; reset elapsed;', queued);
  await seen('unknown; usage unknown', queued);
  const neighbor = await command('focus neighbor', 'Switched to neighbor');
  assert.doesNotMatch(output.slice(neighbor).split('Lane Manager').at(-1), /Lane limit/);
  assert.doesNotMatch(output + stderr, /DO_NOT_PRINT/);
  assert.equal(output.match(/fixture-dispatch/g)?.length, 1);
  assert.doesNotMatch(readFileSync(join(dir, 'sample.json'), 'utf8'), /rateLimits|resetMs/);
  await command('quit --discard');
  assert.deepEqual(await Promise.race([closed, delay(3000, null, { ref: false })]), [0, null], stderr);
});

test('lane ignores duplicates and unrelated clears, accepting only a matching known scope', async () => {
  const { Lane } = await import('../dist/lane.js');
  const lane = new Lane({id:'local',name:'local',cwd:'.',sessionId:'fictional',bypassPermissions:false}, {});
  const initialActivity = lane.lastActivity;
  let changes = 0;
  lane.on('event', e => { if (e.type === 'rate_limit') changes++; });
  const emit = value => lane.handleSessionEvent({type:'rate_limit',signal:readRateLimit(value)});
  const reject = {status:'rejected',rateLimitType:'five_hour'};
  emit(reject);
  emit(reject);
  emit({status:'allowed',rateLimitType:'seven_day'});
  emit({status:'allowed'});
  assert.equal(changes, 1);
  assert.equal(lane.getState().rateLimits[0].status, 'rejected');
  emit({status:'allowed',rateLimitType:'five_hour'});
  assert.equal(changes, 2);
  assert.equal(lane.getState().rateLimits.length, 0);
  assert.equal(lane.lastActivity, initialActivity);
  assert.equal(lane.getState().messages.length, 0);
});
