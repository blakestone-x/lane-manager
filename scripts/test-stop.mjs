// Exercise compiled commands with synthetic storage. Never start SDK sessions.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs, mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const home = mkdtempSync(join(tmpdir(), 'lm-stop-'));
process.env.HOME = process.env.USERPROFILE = home;
const dir = join(home, '.lane-manager', 'lanes');
const stops = join(dir, '.stopped');
const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const inventory = () => spawnSync(process.execPath, [cli, '--list', '--json'], {
  cwd: home, encoding: 'utf8', timeout: 5000, env: { HOME: home, USERPROFILE: home },
});
const { Lane } = await import('../dist/lane.js');
const { LaneManager } = await import('../dist/lane-manager.js');
const { handleCommand } = await import('../dist/commands/handler.js');
const { loadLane, saveLane } = await import('../dist/config.js');
const record = (id, cwd) => ({ config: { id, name: 'review', cwd } });
const write = (file, lane) => writeFileSync(join(dir, file), JSON.stringify(lane));

beforeEach(t => {
  t.mock.method(Lane.prototype, 'start', () => {});
  rmSync(dir, { force: true, recursive: true });
  mkdirSync(dir, { recursive: true });
  write('a.json', record('a', '/main'));
  write('copy.json', record('a', '/backup'));
});
after(() => rmSync(home, { recursive: true, force: true }));

test('explicit stop survives restart, late saves and copied files without deleting backups', async () => {
  write('b.json', record('b', '/same-name'));
  writeFileSync(join(dir, 'c.json'), '{');
  write('recovery.json', record('c', '/recovery'));
  const manager = new LaneManager();
  assert.equal(await manager.restoreAll(), 3);
  const backup = readFileSync(join(dir, 'copy.json'));
  const old = record('a', '/stale');
  const [, result] = await Promise.all([
    saveLane(old), handleCommand('/kill a', manager), saveLane(old),
  ]);
  assert.equal(result.ok, true);
  assert.equal(existsSync(join(dir, 'a.json')), false);
  assert.deepEqual(readFileSync(join(dir, 'copy.json')), backup);
  manager.shutdownAll(); // ordinary exit isn't an explicit stop

  write('a.json', old); // simulate a stale copy written by another process
  const listed = inventory();
  assert.equal(listed.status, 0, listed.stderr);
  const { lanes, skipped } = JSON.parse(listed.stdout);
  assert.deepEqual(lanes.map(l => l.cwd), ['/same-name', '/recovery']);
  assert.equal(skipped, 1); // only the corrupt primary
  const restarted = new LaneManager();
  assert.equal(await loadLane('a'), null);
  assert.equal(await restarted.restoreLane('copy'), null);
  assert.equal(await restarted.restoreAll(), 2);
  assert.equal(restarted.getLane('a'), null);
});

test('stop takes effect during pending restores but is not acknowledged before persistence', async t => {
  const manager = new LaneManager();
  await manager.restoreAll();
  const mkdir = fs.mkdir;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.mock.method(fs, 'mkdir', async (path, options) => {
    if (path.startsWith(stops)) await gate;
    return mkdir(path, options);
  });
  const bulk = manager.restoreAll();
  const single = manager.restoreLane('copy');
  let acknowledged = false;
  const stop = handleCommand('/rm a', manager).then(result => {
    acknowledged = true;
    return result;
  });
  try {
    assert.equal(await bulk, 0);
    assert.equal(await single, null);
    assert.equal(acknowledged, false);
    assert.equal(manager.listLanes().length, 0);
  } finally {
    release();
  }
  assert.equal((await stop).ok, true);
});

test('failed marker creation warns, preserves saves and prevents a local restart', async () => {
  const manager = new LaneManager();
  await manager.restoreAll();
  const primary = readFileSync(join(dir, 'a.json'));
  writeFileSync(stops, 'not a directory');
  const result = await handleCommand('/kill a', manager);
  assert.equal(result.ok, false);
  assert.match(result.message, /may restore on restart/);
  assert.deepEqual(readFileSync(join(dir, 'a.json')), primary);
  assert.equal(await loadLane('copy'), null);
  assert.equal(inventory().status, 1);
  rmSync(stops);
  assert.equal(await manager.restoreAll(), 0);
  assert.equal(await manager.restoreLane('a'), null);
  assert.equal(await new LaneManager().restoreAll(), 1);
});

test('explicit retry shares an in-flight stop write and accepts an existing marker', async t => {
  const manager = new LaneManager();
  await manager.restoreAll();
  write('disk-only.json', record('disk-only', '/not-opened'));
  writeFileSync(stops, 'not a directory');
  assert.equal((await handleCommand('/kill --id a', manager)).ok, false);
  assert.equal((await handleCommand('/kill --id disk-only', manager)).ok, false);
  assert.equal((await handleCommand('/kill --id a', manager)).ok, false);

  rmSync(stops);
  const key = createHash('sha256').update(JSON.stringify('a')).digest('hex');
  mkdirSync(join(stops, key), { recursive: true });
  assert.equal(await manager.restoreAll(), 1); // only disk-only; marker remains authoritative
  assert.equal(await manager.restoreLane('a'), null);

  const mkdir = fs.mkdir;
  let markerWrites = 0;
  t.mock.method(fs, 'mkdir', (path, options) => {
    if (path === join(stops, key)) markerWrites++;
    return mkdir(path, options);
  });
  const [a, b] = await Promise.all([
    handleCommand('/kill --id a', manager), handleCommand('/rm --id a', manager),
  ]);
  assert.equal(a.ok && b.ok, true);
  assert.equal(markerWrites, 1);
  assert.equal(existsSync(join(dir, 'a.json')), false);
  assert.equal(existsSync(join(dir, 'copy.json')), true);
  assert.equal(manager.getLane('disk-only').name, 'review');
  assert.equal((await handleCommand('/kill --id a', manager)).ok, false);
  assert.equal((await new LaneManager().restoreAll()), 1);
});

test('stopping a lane restored from a copy preserves unrelated canonical content', async () => {
  write('a.json', record('other', '/different-id'));
  const manager = new LaneManager();
  assert.equal(await manager.restoreAll(), 2);
  const before = readFileSync(join(dir, 'a.json'));
  assert.equal((await handleCommand('/kill a', manager)).ok, true);
  assert.deepEqual(readFileSync(join(dir, 'a.json')), before);
  assert.equal(existsSync(join(dir, 'copy.json')), true);
  const restarted = new LaneManager();
  assert.equal(await restarted.restoreAll(), 1);
  assert.equal(restarted.getActiveLane().id, 'other');
});

test('extra targets never stop a lane or write a stop marker', async () => {
  const manager = new LaneManager();
  assert.equal(await manager.restoreAll(), 1);
  for (const input of ['/kill review notes', '/rm a\tnotes']) {
    const result = await handleCommand(input, manager);
    assert.equal(result.ok, false, input);
    assert.match(result.message, /Usage:/);
    assert.equal(manager.getLane('a').name, 'review');
    assert.equal(existsSync(join(dir, 'a.json')), true);
    const listed = inventory();
    assert.equal(listed.status, 0, listed.stderr);
    assert.equal(JSON.parse(listed.stdout).lanes.length, 1);
  }
  assert.equal((await handleCommand('/rm  review  ', manager)).ok, true);
  assert.equal(manager.getLane('a'), null);
});

test('partial autosave retains the previous snapshot for list and restore, then recovers', async t => {
  rmSync(join(dir, 'copy.json'));
  const primary = readFileSync(join(dir, 'a.json'));
  const open = fs.open;
  const fault = t.mock.method(fs, 'open', async (...args) => {
    const handle = await open(...args);
    const write = handle.writeFile.bind(handle);
    t.mock.method(handle, 'writeFile', async data => {
      await write(data.slice(0, 8));
      const result = inventory();
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), {
        lanes: [{ name: 'review', cwd: '/main', lastActivity: null, restore: 'fresh' }],
        skipped: 0,
      });
      throw new Error('disk full');
    });
    return handle;
  });
  const update = record('a', '/updated');
  await assert.rejects(saveLane(update), /disk full/);
  fault.mock.restore();
  assert.deepEqual(await fs.readdir(dir), ['a.json']);
  assert.deepEqual(readFileSync(join(dir, 'a.json')), primary);
  assert.deepEqual(await loadLane('a'), record('a', '/main'));
  await saveLane(update);
  assert.deepEqual(await loadLane('a'), update);
  assert.deepEqual(await fs.readdir(dir), ['a.json']);
});

test('failed replacement does not discard the original or leak a staged file', async t => {
  const primary = readFileSync(join(dir, 'a.json'));
  t.mock.method(fs, 'rename', async () => { throw new Error('file busy'); });
  await assert.rejects(saveLane(record('a', '/updated')), /file busy/);
  assert.deepEqual(readFileSync(join(dir, 'a.json')), primary);
  assert.deepEqual((await fs.readdir(dir)).sort(), ['a.json', 'copy.json']);
});

test('ambiguous stops preserve both lanes until an exact ID is chosen', async () => {
  write('b.json', record('b', '/second'));
  const manager = new LaneManager();
  assert.equal(await manager.restoreAll(), 2);
  const run = input => handleCommand(input, manager);
  const listed = () => {
    const result = inventory();
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).lanes.map(l => l.cwd).sort();
  };
  for (const input of ['/kill review', '/rm review']) {
    const result = await run(input);
    assert.equal(result.ok, false, input);
    assert.match(result.message, /ambiguous.*\/list.*--id/i);
  }
  assert.equal(manager.listLanes().length, 2);
  assert.equal(existsSync(stops), false);
  assert.deepEqual(listed(), ['/main', '/second']);
  const { message } = await run('/list');
  assert.match(message, /review.*id=a.*\/main/);
  assert.match(message, /review.*id=b.*\/second/);
  assert.equal((await run('/rm --id b')).ok, true);
  assert.deepEqual(listed(), ['/main']);
  assert.equal((await run('/kill review')).ok, true); // unique again
  assert.deepEqual(listed(), []);
});

test('an ID matching another lane name requires an explicit stop by ID', async () => {
  write('b.json', { config: { id: 'b', name: 'a', cwd: '/second' } });
  const manager = new LaneManager();
  assert.equal(await manager.restoreAll(), 2);
  for (const input of ['/kill a', '/rm --id', '/kill --id review', '/kill --id a b']) {
    assert.equal((await handleCommand(input, manager)).ok, false, input);
  }
  assert.equal(manager.listLanes().length, 2);
  assert.equal((await handleCommand('/kill --id a', manager)).ok, true);
  assert.equal((await handleCommand('/kill --id a', manager)).ok, false); // no name fallback
  assert.equal(manager.getLane('b').name, 'a');
});

test('restoring a copy keeps the original worker reachable by /kill', async () => {
  const manager = new LaneManager();
  assert.equal(await manager.restoreAll(), 1);
  const original = manager.getActiveLane();
  assert.equal(original.cwd, '/main');
  const again = await manager.restoreLane('copy');
  assert.equal(Lane.prototype.start.mock.callCount(), 1);
  assert.equal(again, original);
  assert.equal(manager.getActiveLane(), original);
  assert.equal((await handleCommand('/kill a', manager)).ok, true);
  assert.equal(original.status, 'killed');
});

test('concurrent individual restores share one worker per persisted ID, not per name', async () => {
  write('b.json', record('b', '/same-name'));
  const manager = new LaneManager();
  const [a, duplicate, b] = await Promise.all(['a', 'a', 'b'].map(id => manager.restoreLane(id)));
  assert.equal(Lane.prototype.start.mock.callCount(), 2);
  assert.equal(a, duplicate);
  assert.equal(a.id, 'a');
  assert.equal(b.id, 'b');
  assert.equal(await manager.restoreAll(), 0);
});

test('a failed launch leaves the save available for retry and releases focus', async () => {
  const manager = new LaneManager();
  Lane.prototype.start.mock.mockImplementationOnce(() => { throw new Error('launch failed'); });
  await assert.rejects(manager.restoreLane('a'), /launch failed/);
  assert.equal(manager.getActiveLane(), null);
  assert.deepEqual(manager.listLanes(), []);
  const retry = await manager.restoreLane('a');
  assert.equal(retry.id, 'a');
  assert.equal(manager.getActiveLane(), retry);
  assert.equal(Lane.prototype.start.mock.callCount(), 2);
});

test('/restore reports a failed launch and keeps going without rewriting the failed save', async t => {
  Lane.prototype.start.mock.restore();
  const { ClaudeSession } = await import('../dist/claude-session.js');
  let fail = true;
  const start = t.mock.method(ClaudeSession.prototype, 'start', function () {
    if (fail && this.options.cwd === '/main') throw new Error('internal launcher detail');
  });
  write('b.json', record('b', '/neighbor'));
  const before = readFileSync(join(dir, 'a.json'));
  const manager = new LaneManager();
  const result = await handleCommand('/restore', manager);
  assert.equal(result.ok, false);
  assert.match(result.message, /Restored 1 lane\(s\) from disk/);
  assert.match(result.message, /could not start 1 saved lane/i);
  assert.doesNotMatch(result.message, /internal launcher detail/);
  assert.equal(start.mock.callCount(), 2);
  assert.equal(manager.getLane('a'), null);
  assert.equal(manager.getActiveLane().id, 'b');

  // Flush the successful neighbor's pending write; the failed file must stay untouched.
  await saveLane(manager.getLane('b').toPersisted());
  assert.deepEqual(readFileSync(join(dir, 'a.json')), before);

  fail = false;
  assert.equal((await handleCommand('/restore', manager)).ok, true);
  assert.equal(start.mock.callCount(), 3);
  assert.equal(manager.getLane('a').cwd, '/main');
  assert.equal(manager.getActiveLane().id, 'b');
  await saveLane(manager.getLane('a').toPersisted());
});

test('/restore distinguishes an unreadable inventory from an empty one and can retry', async t => {
  const manager = new LaneManager();
  const start = Lane.prototype.start.mock;
  const original = readFileSync(join(dir, 'a.json'));
  writeFileSync(join(dir, 'corrupt.json'), '{');
  const readdir = fs.readdir;
  let code = 'EACCES';
  t.mock.method(fs, 'readdir', async (path, ...args) => {
    if (path === dir && code) throw Object.assign(new Error('synthetic path detail'), { code });
    return readdir(path, ...args);
  });

  assert.deepEqual(await handleCommand('/restore', manager), {
    ok: false, restored: 0, message: 'Could not read saved lanes. Check lane storage.',
  });
  assert.equal(start.callCount(), 0);
  assert.deepEqual(readFileSync(join(dir, 'a.json')), original);

  code = 'ENOENT';
  assert.deepEqual(await handleCommand('/restore', manager), {
    ok: true, restored: 0, message: 'Restored 0 lane(s) from disk',
  });
  assert.equal(start.callCount(), 0);

  code = '';
  const retry = await handleCommand('/restore', manager);
  assert.equal(retry.ok, false, 'a damaged neighbor still needs attention');
  assert.equal(retry.restored, 1);
  assert.match(retry.message, /Restored 1 lane\(s\) from disk/);
  assert.match(retry.message, /Skipped 1 unreadable or invalid save file/);
  assert.equal(start.callCount(), 1);
  assert.deepEqual(readFileSync(join(dir, 'a.json')), original);
  assert.equal(readFileSync(join(dir, 'corrupt.json'), 'utf8'), '{');
});
