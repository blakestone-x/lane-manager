// Exercise real restore and command routing without starting SDK sessions.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('pause and resume target the focused pane when restored names repeat', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-focus-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  process.env.HOME = process.env.USERPROFILE = home;
  const dir = join(home, '.lane-manager', 'lanes');
  mkdirSync(dir, { recursive: true });
  for (const [id, name] of [['a', 'review'], ['b', 'review'], ['c', 'docs']]) {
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
  assert.equal(await manager.restoreAll(), 3);
  assert.equal(manager.setActiveLane('b'), true); // Tab changes focus by ID.
  assert.deepEqual(await run('/pause'), { ok: true, message: 'Paused review' });
  assert.deepEqual(await run('/resume'), { ok: true, message: 'Resumed review' });
  assert.equal((await run('/pause docs')).ok, true);
  assert.equal((await run('/resume docs')).ok, true);
  assert.deepEqual(calls, [['pause', 'b'], ['resume', 'b'], ['pause', 'c'], ['resume', 'c']]);
});

test('malformed lane commands do not change focus, activity or restore all lanes', async () => {
  const { handleCommand } = await import('../dist/commands/handler.js');
  const calls = [];
  const manager = {
    setActiveLane: () => calls.push('switch'),
    pauseLane: () => calls.push('pause'),
    resumeLane: () => calls.push('resume'),
    restoreAll: () => calls.push('restore'),
  };
  for (const input of ['/switch api docs', '/focus api docs', '/pause api docs', '/resume api docs', '/restore api']) {
    const result = await handleCommand(input, manager);
    assert.equal(result.ok, false, input);
    assert.match(result.message, /Usage:/);
  }
  assert.deepEqual(calls, []);
  assert.equal((await handleCommand('/focus api', manager)).ok, true);
  assert.equal((await handleCommand('/restore ', manager)).ok, true);
  assert.deepEqual(calls, ['switch', 'restore']);
});
