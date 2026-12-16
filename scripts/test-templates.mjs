// Offline command-bar regression: one running process, no agent sessions.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('templates follow edits, invalid JSON, repairs and deletion without restarting', async t => {
  const home = mkdtempSync(join(tmpdir(), 'lm-templates-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  process.env.HOME = process.env.USERPROFILE = home;
  const dir = join(home, '.lane-manager');
  mkdirSync(dir);
  const file = join(dir, 'templates.json');
  const { handleCommand } = await import('../dist/commands/handler.js');
  const { Lane } = await import('../dist/lane.js');
  const { LaneManager } = await import('../dist/lane-manager.js');
  const start = t.mock.method(Lane.prototype, 'start', () => {}); // never start an SDK session
  const manager = new LaneManager();
  const list = () => handleCommand('/templates', manager);

  assert.match((await list()).message, /No templates defined/);
  writeFileSync(file, '[{"name":"docs","cwd":"~/docs"}]');
  assert.ok((await list()).message.includes(join(home, 'docs')));
  assert.equal((await handleCommand('/new first --template docs', manager)).ok, true);
  writeFileSync(file, '\uFEFF[{"name":"docs","cwd":"~/work","description":"New location"}]');
  assert.equal((await handleCommand('/new second --template docs', manager)).ok, true);
  assert.deepEqual(manager.listLanes().map(l => l.cwd), [join(home, 'docs'), join(home, 'work')]);
  assert.match((await list()).message, /New location/);

  writeFileSync(file, '[{"systemPrompt":"not for display",');
  const invalid = await list();
  assert.equal(invalid.ok, false);
  assert.match(invalid.message, /invalid JSON/i);
  assert.doesNotMatch(invalid.message, /not for display/);
  assert.equal((await handleCommand('/new third --template docs', manager)).ok, false);
  assert.equal(manager.listLanes().length, 2);
  writeFileSync(file, Buffer.from('[{"name":"docs","cwd":".","systemPrompt":"bad\xff"}]', 'latin1'));
  assert.match((await list()).message, /Invalid UTF-8/);
  assert.equal((await handleCommand('/new third --template docs', manager)).ok, false);
  assert.equal(start.mock.callCount(), 2);
  writeFileSync(file, '{}');
  assert.match((await list()).message, /array/i);
  writeFileSync(file, '[{"name":"fixed","cwd":"~/fixed"}]');
  assert.match((await list()).message, /fixed/);
  // Optional display metadata should never hide a usable directory or break the list.
  for (const description of ['', '  ', ['not a label'], { toString: 'invalid' }]) {
    writeFileSync(file, JSON.stringify([
      { name: 'docs', cwd: '~/docs', description, systemPrompt: 'PROMPT_SENTINEL' },
      { name: 'api', cwd: '~/api', description: 'API server' },
    ]));
    const result = await list();
    assert.equal(result.ok, true);
    assert.ok(result.message.includes(join(home, 'docs')), result.message);
    assert.match(result.message, /api +API server/);
    assert.doesNotMatch(result.message, /PROMPT_SENTINEL/);
  }
  const docs = { name: 'docs', cwd: '.', systemPrompt: 'PROMPT_SENTINEL' };
  const fixed = { name: 'fixed', cwd: '~' };
  for (const [entries, expected] of [
    [[docs, { ...docs, cwd: 'other' }], /Duplicate template/],
    [[{ ...docs, systemPrompt: ['PROMPT_SENTINEL'] }], /string systemPrompt/],
  ]) {
    writeFileSync(file, JSON.stringify([...entries, fixed]));
    const result = await handleCommand('/new third --template docs', manager);
    assert.equal(result.ok, false);
    assert.match(result.message, expected);
    assert.doesNotMatch(result.message, /PROMPT_SENTINEL/);
    assert.equal(manager.listLanes().length, 2);
    assert.equal(start.mock.callCount(), 2);
  }
  assert.equal((await handleCommand('/new third -t fixed', manager)).ok, true);
  writeFileSync(file, JSON.stringify([docs]));
  assert.equal((await handleCommand('/new fourth ~/override -t docs', manager)).ok, true);
  assert.equal(manager.listLanes().at(-1).cwd, join(home, 'override'));
  unlinkSync(file);
  assert.match((await list()).message, /No templates defined/);
});
