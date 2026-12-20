// Offline CLI regressions: isolated homes, no SDK sessions or credentials.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'lm-list-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.lane-manager', 'lanes');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const node = (...args) => spawnSync(process.execPath, args, {
    cwd: home, encoding: 'utf8', timeout: 5000,
    env: { HOME: home, USERPROFILE: home },
  });
  return { dir, node, run: (...args) => node(cli, ...args) };
}

test('empty lists do not create lane storage', t => {
  const { dir, run } = fixture(t);
  assert.equal(run('--list').stdout.trim(), 'No saved lanes.');
  assert.deepEqual(JSON.parse(run('--list', '--json').stdout), { lanes: [], skipped: 0 });
  assert.equal(existsSync(dir), false);
});

test('valid lanes survive broken neighbors; JSON includes only inventory metadata', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.json'), 'null');
  writeFileSync(join(dir, 'b.json'), '{');
  writeFileSync(join(dir, 'c.json'), JSON.stringify({
    config: { id: 'c', name: 'Review', cwd: '/demo', sessionId: 'hidden', systemPrompt: 'hidden' },
    messages: [{ content: 'hidden' }], sessionEstablished: true, lastActivity: 12345,
  }));
  writeFileSync(join(dir, 'd.json'), JSON.stringify({
    config: { id: 'd', name: 'Draft', cwd: '/docs' },
  }));
  const plain = run('--list');
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Review +\/demo/);
  assert.match(plain.stderr, /Skipped 2/);
  const json = run('--list', '--json');
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { lanes: [
    { name: 'Review', cwd: '/demo', lastActivity: 12345, restore: 'resume' },
    { name: 'Draft', cwd: '/docs', lastActivity: null, restore: 'fresh' },
  ], skipped: 2 });
});

test('blank embedded lane IDs are invalid, not part of the saved restore plan', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const names = ['empty', 'whitespace', 'healthy'];
  const fixtures = ['', '  \t', 'valid-id'].map((id, index) => JSON.stringify({
    config: { id, name: names[index], cwd: '/fixture', sessionId: 'private-fixture-session' },
    sessionEstablished: true,
  }));
  const files = names.map(name => join(dir, name + '.json'));
  files.forEach((file, index) => writeFileSync(file, fixtures[index]));

  const detailed = run('--list', '--details', '--json');
  assert.equal(detailed.status, 0, detailed.stderr);
  assert.deepEqual(JSON.parse(detailed.stdout), {
    lanes: [{ id: 'valid-id', name: 'healthy', cwd: '/fixture', lastActivity: null, restore: 'resume' }],
    skipped: 2,
  });
  const summary = run('--list', '--summary', '--json', '--explain-skips');
  assert.equal(summary.status, 0, summary.stderr);
  assert.deepEqual(JSON.parse(summary.stdout), {
    schemaVersion: 1, source: 'lane-manager', kind: 'saved-lane-summary', total: 1, fresh: 0, resume: 1, skipped: 2,
  });
  assert.match(summary.stderr, /0 duplicate, 2 invalid, 0 unreadable/);
  assert.doesNotMatch(summary.stdout + summary.stderr, /healthy|fixture|empty|whitespace|valid-id/);
  assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), fixtures);
});

test('quiet legacy restores cannot invent the newest saved activity', t => {
  const { dir, run, node } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const entries = [
    ['dated', { lastActivity: 1000 }],
    ['missing', {}],
    ['unknown', { lastActivity: null }],
  ].map(([id, fields]) => [join(dir, id + '.json'), JSON.stringify({
    config: { id, name: id, cwd: '/fixture' }, ...fields,
  })]);
  for (const [path, raw] of entries) writeFileSync(path, raw);
  const summaryFlags = ['--list', '--summary', '--json'];
  const before = run(...summaryFlags);
  assert.equal(before.status, 0, before.stderr);
  assert.deepEqual(entries.map(([path]) => readFileSync(path, 'utf8')), entries.map(([, raw]) => raw));

  const dist = new URL('../dist/', import.meta.url);
  const restored = node('--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { ClaudeSession } from ${JSON.stringify(new URL('claude-session.js', dist).href)};
    import { LaneManager } from ${JSON.stringify(new URL('lane-manager.js', dist).href)};
    ClaudeSession.prototype.start = function () { this.emit('event', { type: 'ready' }); };
    assert.equal(await new LaneManager().restoreAll(), 3);
  `);
  assert.equal(restored.status, 0, restored.stderr);
  const recent = run('--list', '--recent', '1', '--json');
  assert.equal(recent.status, 0, recent.stderr);
  assert.equal(JSON.parse(recent.stdout).lanes[0].name, 'dated');
  const result = run('--list', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).lanes.map(lane => lane.lastActivity), [1000, null, null]);
  assert.equal(run(...summaryFlags).stdout, before.stdout);
});

test('JSON alone fails instead of opening the interactive UI', t => {
  const { dir, run } = fixture(t);
  const result = run('--json');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--json requires --list/);
  assert.equal(existsSync(dir), false);
});

test('unreadable storage is not reported as an empty list', t => {
  const { dir, run } = fixture(t);
  mkdirSync(join(dir, '..'), { recursive: true });
  writeFileSync(dir, 'not a directory');
  const result = run('--list', '--json');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
});

test('usage displays only saved counters and distinguishes zero from unknown', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const complete = { input: 20, output: 0, cacheRead: 100, cacheWrite: 7, costUsd: 0.01234 };
  for (const [id, tokens] of [
    ['a', { ...complete, extra: 'hidden' }],
    ['b', { input: -1, output: 'hidden', cacheRead: 1.5, costUsd: 0 }],
    ['c', undefined],
  ]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({
      config: { id, name: id, cwd: '/demo', systemPrompt: 'hidden' }, tokens,
    }));
  }
  const plain = run('--list', '--usage');
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /in=20 out=0 cacheR=100 cacheW=7 cost=\$0\.0123/);
  assert.match(plain.stdout, /in=\? out=\? cacheR=\? cacheW=\? cost=\$0\.0000/);
  assert.doesNotMatch(plain.stdout, /hidden/);
  const json = run('--list', '--usage', '--json');
  assert.equal(json.status, 0, json.stderr);
  assert.doesNotMatch(json.stdout, /hidden/);
  const unknown = { input: null, output: null, cacheRead: null, cacheWrite: null, costUsd: null };
  assert.deepEqual(JSON.parse(json.stdout).lanes.map(lane => lane.usage),
    [complete, { ...unknown, costUsd: 0 }, unknown]);
  assert.doesNotMatch(run('--list', '--json').stdout, /usage|costUsd/);
});

test('compiled restore never turns unknown saved usage into zero', t => {
  const { dir, run, node } = fixture(t);
  const home = join(dir, '..', '..');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const preload = join(home, 'offline-usage.mjs');
  mkdirSync(dir, { recursive: true });
  const known = { input: 9, output: 0, cacheRead: 3, cacheWrite: 0, costUsd: 0 };
  const unknown = { input: null, output: null, cacheRead: null, cacheWrite: null, costUsd: null };
  for (const [id, tokens] of [
    ['complete', known],
    ['missing', undefined],
    ['partial', { input: 0, output: -1, cacheRead: 'not-a-count', costUsd: 0.25 }],
  ]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ config: { id, name: id, cwd: join(home, id) }, tokens }));
  }
  writeFileSync(preload, `
    import { ClaudeSession } from ${JSON.stringify(new URL('../dist/claude-session.js', import.meta.url).href)};
    import { basename } from 'node:path';
    const advance = process.argv.includes('fixture-advance');
    ClaudeSession.prototype.start = function () {
      this.emit('event', { type: 'ready' });
      if (advance && ['complete', 'partial'].includes(basename(this.options.cwd))) {
        this.emit('event', { type: 'turn_complete', usage: {
          input: 4, output: 5, cacheRead: 6, cacheWrite: 7, costUsd: 0.125
        } });
      }
    };
    ClaudeSession.prototype.shutdown = () => {};
    process.stdin.isTTY = true;
    process.stdin.setRawMode = enabled => {
      if (enabled) setTimeout(() => process.stdin.emit('data', Buffer.from([3])), 100);
      return process.stdin;
    };
    process.stdin.ref ??= () => process.stdin;
    process.stdin.unref ??= () => process.stdin;
  `);
  function usage() {
    const result = run('--list', '--usage', '--json');
    assert.equal(result.status, 0, result.stderr);
    return Object.fromEntries(JSON.parse(result.stdout).lanes.map(row => [row.name, row.usage]));
  }
  const before = { complete: known, missing: unknown, partial: { ...unknown, input: 0, costUsd: 0.25 } };
  assert.deepEqual(usage(), before);
  const quiet = node('--import', preload, cli);
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.match(quiet.stdout, /3 lanes/);
  assert.deepEqual(usage(), before);
  assert.match(run('--list', '--usage').stdout, /in=0 out=\? cacheR=\? cacheW=\? cost=\$0\.2500/);

  const turn = node('--import', preload, cli, '--model', 'fixture-advance');
  assert.equal(turn.status, 0, turn.stderr);
  assert.deepEqual(usage(), {
    ...before,
    complete: { input: 13, output: 5, cacheRead: 9, cacheWrite: 7, costUsd: 0.125 },
    partial: { ...unknown, input: 4, costUsd: 0.375 },
  });
});

test('restored status sums valid saved counters without coercing damaged ones', t => {
  const { dir, node } = fixture(t);
  mkdirSync(dir, { recursive: true });
  for (const [id, tokens] of [
    ['a', { input: '12', output: 7, cacheRead: -20, cacheWrite: 1.1, costUsd: '0.5' }],
    ['b', { input: 5, output: 2, cacheRead: 3, cacheWrite: 4, costUsd: 0.125 }],
    ['c', { input: Number.MAX_SAFE_INTEGER + 1, output: true, costUsd: -1 }],
    ['d', undefined],
  ]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({
      config: { id, name: id, cwd: '/demo' }, tokens, messages: [{ content: 'saved' }],
    }));
  }

  const dist = new URL('../dist/', import.meta.url);
  const result = node('--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { Lane } from ${JSON.stringify(new URL('lane.js', dist).href)};
    import { LaneManager } from ${JSON.stringify(new URL('lane-manager.js', dist).href)};
    import { handleCommand } from ${JSON.stringify(new URL('commands/handler.js', dist).href)};
    Lane.prototype.start = () => {};
    const manager = new LaneManager();
    assert.equal(await manager.restoreAll(), 4);
    assert.equal(manager.getLane('a').messages[0].content, 'saved');
    const result = await handleCommand('/status', manager);
    assert.equal(result.ok, true);
    console.log(result.message);
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /in=5 out=9 cacheR=3 cacheW=4 cost=\$0\.1250/);
});

test('usage alone never launches a session or creates storage', t => {
  const { dir, run } = fixture(t);
  const result = run('--usage');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--usage requires --list/);
  assert.equal(run('--list', '--usage').stdout.trim(), 'No saved lanes.');
  assert.equal(existsSync(dir), false);
});

test('copied saves count once by lane ID, using the same file order as restore', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  for (const [file, id, cwd, input] of [
    ['z-copy', 'a', '/duplicate', 999],
    ['b', 'b', '/second', 23],
    ['a', 'a', '/first', 42],
  ]) {
    writeFileSync(join(dir, file + '.json'), JSON.stringify({
      config: { id, name: 'Review', cwd }, tokens: { input },
    }));
  }
  // An unreadable record must not claim the ID of a later valid save.
  writeFileSync(join(dir, '0.json'), JSON.stringify({ config: { id: 'a' } }));
  const plain = run('--list', '--usage');
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /duplicate|999/);
  assert.match(plain.stderr, /Skipped 2.*duplicate/);
  const json = run('--list', '--usage', '--json');
  assert.equal(json.status, 0, json.stderr);
  const { lanes, skipped } = JSON.parse(json.stdout);
  assert.equal(skipped, 2);
  assert.deepEqual(lanes.map(l => [l.name, l.cwd, l.usage.input]),
    [['Review', '/first', 42], ['Review', '/second', 23]]);
});

test('an in-flight autosave cannot bring a removed lane back into the restore plan', t => {
  const { run, node } = fixture(t);
  const config = new URL('../dist/config.js', import.meta.url).href;
  // Same ordering as an activity event immediately followed by /kill.
  const writer = node('--input-type=module', '-e', `
    import { saveLane, deleteSavedLane } from ${JSON.stringify(config)};
    const lane = id => ({ config: { id, name: id, cwd: '/demo' } });
    await saveLane(lane('old'));
    await Promise.all([
      saveLane(lane('old')),
      deleteSavedLane('old'),
      saveLane(lane('keep')),
    ]);
  `);
  assert.equal(writer.status, 0, writer.stderr);
  const result = run('--list', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    lanes: [{ name: 'keep', cwd: '/demo', lastActivity: null, restore: 'fresh' }],
    skipped: 0,
  });
});

test('a failed save still permits newer snapshots and removal', t => {
  const { run, node } = fixture(t);
  const config = new URL('../dist/config.js', import.meta.url).href;
  const writer = node('--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { saveLane, deleteSavedLane } from ${JSON.stringify(config)};
    const lane = id => ({ config: { id, name: id, cwd: '/demo' } });
    await saveLane(lane('old'));
    const invalid = id => ({ ...lane(id), lastActivity: 1n });
    await Promise.all([
      assert.rejects(saveLane(invalid('old')), TypeError),
      deleteSavedLane('old'),
      assert.rejects(saveLane(invalid('keep')), TypeError),
      saveLane({ ...lane('keep'), lastActivity: 1 }),
      saveLane({ ...lane('keep'), lastActivity: 2 }),
    ]);
  `);
  assert.equal(writer.status, 0, writer.stderr);
  const result = run('--list', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    lanes: [{ name: 'keep', cwd: '/demo', lastActivity: 2, restore: 'fresh' }],
    skipped: 0,
  });
});

test('canonical autosaves outrank earlier backup filenames, with deterministic fallback', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const record = (id, name, lastActivity, sessionEstablished = false) => JSON.stringify({
    config: { id, name, cwd: '/demo', sessionId: 'synthetic-session' }, sessionEstablished, lastActivity,
    messages: [{ content: name, role: 'assistant' }],
  });
  const entries = [
    ['00-old-copy.json', record('z', 'First backup', 1)],
    ['01-newer-copy.json', record('z', 'Other backup', 9)],
    ['a.json', record('a', 'Neighbor', 3)],
    ['z.json', record('z', 'Current autosave', 7, true)],
  ];
  for (const [name, raw] of entries) writeFileSync(join(dir, name), raw);

  const listed = () => {
    const result = run('--list', '--json');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const neighbor = { name: 'Neighbor', cwd: '/demo', lastActivity: 3, restore: 'fresh' };
  const primary = listed();
  assert.deepEqual(primary, { lanes: [
    { name: 'Current autosave', cwd: '/demo', lastActivity: 7, restore: 'resume' }, neighbor,
  ], skipped: 2 });
  const summary = run('--list', '--summary', '--json', '--explain-skips');
  assert.equal(summary.status, 0, summary.stderr);
  assert.deepEqual(JSON.parse(summary.stdout), {
    schemaVersion: 1, source: 'lane-manager', kind: 'saved-lane-summary', total: 2, fresh: 1, resume: 1, skipped: 2,
  });
  assert.match(summary.stderr, /2 duplicate, 0 invalid, 0 unreadable/);
  for (const [name, raw] of entries) assert.equal(readFileSync(join(dir, name), 'utf8'), raw);

  writeFileSync(join(dir, 'z.json'), '{');
  assert.deepEqual(listed(), { lanes: [
    { name: 'First backup', cwd: '/demo', lastActivity: 1, restore: 'fresh' }, neighbor,
  ], skipped: 2 });
  const first = { name: 'First backup', cwd: '/demo', lastActivity: 1, restore: 'fresh' };
  rmSync(join(dir, 'z.json'));
  assert.deepEqual(listed(), { lanes: [first, neighbor], skipped: 1 });

  // A matching basename must not lend authority to someone else's ID.
  writeFileSync(join(dir, 'z.json'), record('other-id', 'Different lane', 4));
  assert.deepEqual(listed(), { lanes: [first, neighbor,
    { name: 'Different lane', cwd: '/demo', lastActivity: 4, restore: 'fresh' },
  ], skipped: 1 });
  rmSync(join(dir, 'z.json'));
  // Exact spelling, not a case-folded canonical name (works on all volumes).
  writeFileSync(join(dir, 'Z.json'), record('z', 'Different casing', 8));
  assert.deepEqual(listed(), { lanes: [first, neighbor], skipped: 2 });
});

test('broken transcripts cannot displace a usable copy or crash the restore pane', t => {
  const { dir, run, node } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const records = [
    ['a', [null]],
    ['b', { content: 'hidden' }],
    ['c', [{ role: 'user', content: {} }]],
    ['d', [{ role: 'tool', content: 'hidden', toolName: 42 }]],
    ['e', [{ role: {}, content: 'hidden' }]],
    ['usable', [{ role: 'user', content: 'hidden' }]],
  ];
  for (const [name, messages] of records) {
    writeFileSync(join(dir, name + '.json'), JSON.stringify({
      config: { id: name === 'usable' ? 'a' : name, name, cwd: '/demo' }, messages,
    }));
  }
  const result = run('--list', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    lanes: [{ name: 'usable', cwd: '/demo', lastActivity: null, restore: 'fresh' }],
    skipped: 5,
  });
  const config = new URL('../dist/config.js', import.meta.url).href;
  const restore = node('--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { loadLane, listSavedLanes } from ${JSON.stringify(config)};
    assert.equal(await loadLane('a'), null);
    assert.deepEqual((await listSavedLanes()).map(lane => lane.config.name), ['usable']);
  `);
  assert.equal(restore.status, 0, restore.stderr);
});

test('UTF-8 BOMs are accepted and invalid bytes cannot claim a saved lane ID', t => {
  const { dir, run, node } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const record = (id, name) => JSON.stringify({
    config: { id, name, cwd: '/demo' }, messages: [{ content: 'hidden' }],
  });
  writeFileSync(join(dir, 'a.json'), '\uFEFF' + record('a', 'Café'));
  const broken = Buffer.from(record('b', 'damaged'));
  broken[broken.indexOf('hidden')] = 0xff;
  writeFileSync(join(dir, 'b.json'), broken);
  writeFileSync(join(dir, 'copy.json'), record('b', 'backup'));

  const result = run('--list', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    lanes: [
      { name: 'Café', cwd: '/demo', lastActivity: null, restore: 'fresh' },
      { name: 'backup', cwd: '/demo', lastActivity: null, restore: 'fresh' },
    ],
    skipped: 1,
  });
  const config = new URL('../dist/config.js', import.meta.url).href;
  const restore = node('--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { loadLane, listSavedLanes } from ${JSON.stringify(config)};
    assert.equal((await loadLane('a')).config.name, 'Café');
    assert.equal(await loadLane('b'), null);
    assert.deepEqual((await listSavedLanes()).map(lane => lane.config.name), ['Café', 'backup']);
  `);
  assert.equal(restore.status, 0, restore.stderr);
});

test('invalid saved model or prompt cannot displace a usable lane at restore', t => {
  const { dir, run, node } = fixture(t);
  mkdirSync(dir, { recursive: true });
  for (const [name, id, fields] of [
    ['a', 'review', { model: ['sonnet'] }],
    ['b', 'docs', { systemPrompt: { text: 'hidden' } }],
    ['c', 'review', { model: 'sonnet', systemPrompt: 'hidden' }],
    ['d', 'docs', {}],
  ]) {
    writeFileSync(join(dir, name + '.json'), JSON.stringify({
      config: { id, name, cwd: '/demo', ...fields },
    }));
  }
  const result = run('--list', '--json');
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    lanes: ['c', 'd'].map(name => ({ name, cwd: '/demo', lastActivity: null, restore: 'fresh' })),
    skipped: 2,
  });
  const config = new URL('../dist/config.js', import.meta.url).href;
  const restore = node('--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { loadLane, listSavedLanes } from ${JSON.stringify(config)};
    assert.equal(await loadLane('a'), null);
    assert.equal(await loadLane('b'), null);
    assert.deepEqual((await listSavedLanes()).map(lane => lane.config.name), ['c', 'd']);
  `);
  assert.equal(restore.status, 0, restore.stderr);
});

test('invalid resume IDs cannot hide usable copies or advertise a resumable lane', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  function save(file, id, sessionId, sessionEstablished = true) {
    writeFileSync(join(dir, file + '.json'), JSON.stringify({
      config: { id, name: file, cwd: '/demo', sessionId }, sessionEstablished,
    }));
  }
  save('a', 'review', { value: 'broken' });
  save('b', 'docs', '   ');
  save('c', 'review', 'usable');
  save('d', 'legacy', undefined);
  save('e', 'draft', {}, false); // unused; fresh lanes generate a new ID
  const result = run('--list', '--json');
  assert.equal(result.status, 0, result.stderr);
  const { lanes, skipped } = JSON.parse(result.stdout);
  assert.deepEqual(lanes.map(lane => [lane.name, lane.restore]), [
    ['c', 'resume'], ['d', 'fresh'], ['e', 'fresh'],
  ]);
  assert.equal(skipped, 2);
});

test('restore-mode filters the deduplicated plan, not the scan or skipped count', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  for (const [file, id, established] of [['a', 'x', true], ['b', 'x', false], ['c', 'y', false]]) {
    writeFileSync(join(dir, file + '.json'), JSON.stringify({
      config: { id, name: file, cwd: '/' + file, sessionId: 'hidden' },
      sessionEstablished: established, tokens: { input: 11 },
    }));
  }
  const fresh = run('--list', '--restore-mode', 'fresh', '--usage', '--json');
  assert.equal(fresh.status, 0, fresh.stderr);
  const { lanes, skipped } = JSON.parse(fresh.stdout);
  assert.equal(skipped, 1);
  assert.deepEqual(lanes.map(l => [l.name, l.restore, l.usage.input]), [['c', 'fresh', 11]]);
  assert.doesNotMatch(fresh.stdout, /hidden/);
  const resume = run('--list', '--restore-mode', 'resume');
  assert.equal(resume.status, 0, resume.stderr);
  assert.match(resume.stdout.trim(), /^a +\/a$/);
  assert.match(resume.stderr, /Skipped 1/);
});

test('restore-mode requires a list and known mode, and distinguishes no matches', t => {
  const { dir, run } = fixture(t);
  for (const args of [['--restore-mode', 'fresh'], ['--list', '--restore-mode', 'all']]) {
    const bad = run(...args);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--restore-mode/);
    assert.equal(bad.stdout, '');
  }
  assert.equal(existsSync(dir), false);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'a.json'), JSON.stringify({ config: { id: 'a', name: 'A', cwd: '/a' } }));
  assert.equal(run('--list', '--restore-mode', 'resume').stdout.trim(), 'No saved lanes match restore mode: resume.');
});

test('recent ranks matching lanes after deduplication, preserving ties and unknowns', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  for (const [file, id, lastActivity] of [
    ['a', 'a', undefined], ['b', 'b', 0], ['c', 'c', 30], ['d', 'd', 30],
    ['e', 'e', '999'], ['f', 'f', 50], ['g', 'g', 100], ['z', 'a', 200],
  ]) {
    writeFileSync(join(dir, file + '.json'), JSON.stringify({
      config: { id, name: file, cwd: '/' + file, sessionId: 'hidden' },
      sessionEstablished: id === 'g', lastActivity, tokens: { input: 11 },
    }));
  }
  const plain = run('--list', '--recent', '2');
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout.trim(), /^g +\/g\r?\nf +\/f$/);
  const recent = n => {
    const result = run('--list', '--restore-mode', 'fresh', '--recent', n, '--usage', '--json');
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /hidden/);
    const { lanes, skipped } = JSON.parse(result.stdout);
    assert.equal(skipped, 1);
    assert.ok(lanes.every(l => l.usage.input === 11));
    return lanes.map(l => l.name);
  };
  assert.deepEqual(recent('2'), ['f', 'c']);
  assert.deepEqual(recent('10'), ['f', 'c', 'd', 'b', 'a', 'e']);
  assert.deepEqual(JSON.parse(run('--list', '--json').stdout).lanes.map(l => l.name),
    ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
});

test('recent requires a list and a positive safe integer without starting the UI', t => {
  const { dir, run } = fixture(t);
  for (const n of ['0', '-1', '1.2', '2x', '1e2', '9007199254740992', '']) {
    const result = run('--list', '--recent', n);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--recent/);
    assert.equal(result.stdout, '');
  }
  assert.match(run('--recent', '2').stderr, /--recent requires --list/);
  assert.equal(run('--list', '--recent', '1').stdout.trim(), 'No saved lanes.');
  assert.equal(existsSync(dir), false);
});

test('find searches only names and folders, after deduplication and before recent', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const save = (file, id, name, cwd, lastActivity, sessionEstablished = false) =>
    writeFileSync(join(dir, file + '.json'), JSON.stringify({
      config: { id, name, cwd, sessionId: 'api.v1', systemPrompt: 'api.v1' },
      messages: [{ content: 'api.v1' }], lastActivity, sessionEstablished,
    }));
  save('a', 'a', 'API.v1 docs', '/docs', 1);
  save('b', 'b', 'Review', '/repo/api.V1', 2);
  save('c', 'c', 'APIxv1', '/other', 3);
  save('d', 'd', 'API.v1 live', '/live', 4, true);
  save('e', 'c', 'API.v1 copy', '/copy', 5);
  const args = ['--list', '--find', 'api.v1', '--restore-mode', 'fresh'];
  const plain = run(...args);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /^API\.v1 docs +\/docs\r?\nReview +\/repo\/api.V1\s*$/);
  assert.match(plain.stderr, /Skipped 1/);
  const json = run(...args, '--recent', '1', '--usage', '--json');
  assert.equal(json.status, 0, json.stderr);
  const { lanes, skipped } = JSON.parse(json.stdout);
  assert.deepEqual(lanes.map(l => l.name), ['Review']);
  assert.ok(lanes[0].usage);
  assert.equal(skipped, 1);
  assert.equal(run('--list', '--find', 'xyz').stdout.trim(), 'No saved lanes match the filters.');
  assert.deepEqual(JSON.parse(run('--list', '--find', 'xyz', '--json').stdout), { lanes: [], skipped: 1 });
});

test('find requires a list and nonblank text without creating storage', t => {
  const { dir, run } = fixture(t);
  assert.match(run('--find', 'docs').stderr, /--find requires --list/);
  for (const value of ['', '   ']) {
    const result = run('--list', '--find', value);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--find requires nonblank text/);
  }
  assert.equal(existsSync(dir), false);
});

test('invalid activity cannot take a recent slot ahead of a dated lane', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  for (const [id, lastActivity] of [
    ['overflow', 1e30], ['fraction', 300.5], ['negative', -1], ['epoch', 0], ['dated', 100],
  ]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({
      config: { id, name: id, cwd: '/demo' }, lastActivity,
    }));
  }
  const plain = run('--list', '--recent', '1');
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout.trim(), /^dated +\/demo$/);
  const { lanes, skipped } = JSON.parse(run('--list', '--recent', '5', '--json').stdout);
  assert.equal(skipped, 0);
  assert.deepEqual(lanes.map(l => [l.name, l.lastActivity]), [
    ['dated', 100], ['epoch', 0], ['fraction', null], ['negative', null], ['overflow', null],
  ]);
  const all = JSON.parse(run('--list', '--json').stdout);
  assert.equal(all.lanes.find(l => l.name === 'overflow').lastActivity, null);
});

test('unquoted extra words cannot silently broaden searches or select the wrong template', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  for (const [id, name] of [['a', 'Demo Project'], ['b', 'Demo Draft']]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ config: { id, name, cwd: '/work' } }));
  }
  const quoted = run('--list', '--find', 'Demo Project', '--json');
  assert.equal(quoted.status, 0, quoted.stderr);
  assert.deepEqual(JSON.parse(quoted.stdout).lanes.map(l => l.name), ['Demo Project']);
  for (const args of [
    ['--list', '--find', 'Demo', 'Project', '--json'],
    ['--check-template', 'Demo', 'Project'],
    ['--list', '--', 'Project'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, result.stdout);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /quote values containing spaces/i);
  }
});

test('missing launch values cannot consume list or restore switches', t => {
  const { dir, run } = fixture(t);
  for (const args of [
    ['--model', '--list'], ['-m', '--no-restore', '--list'],
    ['--claude-bin', '--list'], ['--claude-bin', '--no-restore', '--list'],
    ['--model=', '--list'], ['--claude-bin', '  ', '--list'],
    ['--model', '--list', '--model', 'opus', '--list'],
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /Expected a nonblank value/);
  }
  const valid = run('-m', 'my-model', '--claude-bin', './-custom path', '--list', '--json');
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout), { lanes: [], skipped: 0 });
  assert.equal(existsSync(dir), false);
});

test('missing find text cannot swallow output flags; equals allows literal flags', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'demo.json'), JSON.stringify({
    config: { id: 'demo', name: 'demo--json', cwd: '/demo' },
  }));
  for (const args of [[], ['--json'], ['--usage'], ['--find', 'demo']]) {
    const result = run('--list', '--find', ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--find requires nonblank text/);
  }
  const literal = run('--list', '--find=--json', '--json');
  assert.equal(literal.status, 0);
  assert.deepEqual(JSON.parse(literal.stdout).lanes.map(l => l.name), ['demo--json']);
});

test('details distinguish identically named lanes without showing session data', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  for (const [id, lastActivity] of [['one', -1], ['two', 0]]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({
      config: { id, name: 'Review', cwd: '/demo', sessionId: 'hidden', systemPrompt: 'hidden' },
      sessionEstablished: id === 'two', lastActivity, tokens: { input: 7 },
    }));
  }
  const args = ['--list', '--details', '--recent', '2', '--usage'];
  const plain = run(...args);
  assert.equal(plain.status, 0, plain.stderr);
  assert.doesNotMatch(plain.stdout, /hidden/);
  assert.match(plain.stdout, /id=two restore=resume lastActivity=1970-01-01T00:00:00.000Z\s+in=7/);
  assert.match(plain.stdout, /id=one restore=fresh lastActivity=\?/);
  const json = run(...args, '--restore-mode', 'resume', '--json');
  assert.equal(json.status, 0, json.stderr);
  assert.doesNotMatch(json.stdout, /hidden/);
  const expected = JSON.parse(run('--list', '--usage', '--restore-mode', 'resume', '--json').stdout);
  assert.equal(expected.lanes[0].id, undefined);
  expected.lanes[0].id = 'two';
  assert.deepEqual(JSON.parse(json.stdout), expected);
});

test('details alone fails before launching the UI', t => {
  const { dir, run } = fixture(t);
  assert.match(run('--details').stderr, /--details requires --list/);
  assert.equal(existsSync(dir), false);
});

test('working-folder preflight reports each shown lane without writing its save', t => {
  const { dir, run } = fixture(t);
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(dir, '..', '..', 'work here'));
  writeFileSync(join(dir, '..', '..', 'notes.txt'), 'not a directory');
  const saved = [
    ['a', 'work here', 'directory'],
    ['b', 'removed project', 'missing'],
    ['c', 'notes.txt', 'not-directory'],
    ['d', 'bad\0path', 'unavailable'],
  ];
  const files = saved.map(([id, cwd]) => {
    const file = join(dir, id + '.json');
    const contents = JSON.stringify({ config: { id, name: id, cwd, systemPrompt: 'synthetic-hidden' } });
    writeFileSync(file, contents);
    return { file, contents };
  });
  const list = run('--list', '--check-cwd', '--details', '--json');
  assert.equal(list.status, 1, list.stderr);
  assert.equal(list.stderr, '');
  const result = JSON.parse(list.stdout);
  assert.deepEqual(result.lanes.map(lane => [lane.id, lane.cwd, lane.cwdStatus]), saved);
  assert.equal(result.skipped, 0);
  assert.doesNotMatch(list.stdout, /synthetic-hidden|ERR_INVALID_ARG_VALUE/);
  const text = run('--list', '--check-cwd');
  assert.equal(text.status, 1);
  assert.match(text.stdout, /cwd=missing/);
  assert.match(text.stdout, /cwd=not-directory/);
  assert.match(text.stdout, /cwd=unavailable/);
  assert.doesNotMatch(run('--list', '--json').stdout, /cwdStatus/);

  // Failure status only applies to rows that survive the existing filters.
  const filtered = run('--list', '--check-cwd', '--find', 'work here', '--json');
  assert.equal(filtered.status, 0, filtered.stderr);
  assert.deepEqual(JSON.parse(filtered.stdout).lanes.map(lane => lane.cwdStatus), ['directory']);
  const empty = run('--list', '--check-cwd', '--find', 'no matches', '--json');
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), { lanes: [], skipped: 0 });
  for (const { file, contents } of files) assert.equal(readFileSync(file, 'utf8'), contents);
});

test('working-folder preflight alone never starts the UI or creates storage', t => {
  const { dir, run } = fixture(t);
  const result = run('--check-cwd');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--check-cwd requires --list/);
  assert.equal(existsSync(dir), false);
});

test('working-folder preflight distinguishes a permission error and skips older rows', t => {
  const { dir, node } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const home = join(dir, '..', '..');
  const preload = join(home, 'mock-stat.mjs');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  writeFileSync(preload, `
    import fs from 'node:fs/promises';
    import { syncBuiltinESMExports } from 'node:module';
    const original = fs.stat;
    fs.stat = async (path, ...options) => {
      if (path === 'restricted-work') {
        console.error('synthetic stat attempted');
        throw Object.assign(new Error('synthetic permission error detail'), { code: 'EACCES' });
      }
      return original(path, ...options);
    };
    syncBuiltinESMExports();
  `);
  for (const [id, cwd, lastActivity] of [['a', 'restricted-work', 1], ['b', '.', 2]]) {
    writeFileSync(join(dir, id + '.json'), JSON.stringify({ config: { id, name: id, cwd }, lastActivity }));
  }
  const args = ['--import', preload, cli, '--list', '--check-cwd', '--json'];
  const full = node(...args);
  assert.equal(full.status, 1);
  assert.deepEqual(JSON.parse(full.stdout).lanes.map(lane => lane.cwdStatus), ['unavailable', 'directory']);
  assert.match(full.stderr, /synthetic stat attempted/);
  assert.doesNotMatch(full.stderr, /synthetic permission error detail/);
  const recent = node(...args, '--recent', '1');
  assert.equal(recent.status, 0, recent.stderr);
  assert.equal(recent.stderr, '');
  assert.equal(JSON.parse(recent.stdout).lanes.length, 1);
});

const summaryArgs = ['--list', '--summary', '--json'];

test('saved-lane summary emits only portable counts and leaves saves untouched', t => {
  const { dir, run, node } = fixture(t);
  mkdirSync(dir, { recursive: true });
  const save = (id, established) => JSON.stringify({
    config: {
      id, name: 'fixture-name', cwd: '/fixture-working-dir', sessionId: 'fixture-session',
      systemPrompt: 'fixture-prompt', model: 'fixture-model',
    },
    sessionEstablished: established,
    messages: [{ content: 'fixture-provider-output', role: 'assistant' }],
    lastActivity: 56789,
    tokens: { costUsd: 1234 },
  });
  const files = [
    ['a.json', save('fixture-fresh-id', false)],
    ['b.json', save('fixture-resume-id', true)],
    ['c-copy.json', save('fixture-resume-id', false)],
    ['d-invalid.json', '{ fixture-invalid-file'],
    ['e-alternate.json', save('fixture-stopped-id', true)],
  ];
  for (const [name, raw] of files) writeFileSync(join(dir, name), raw);
  const config = new URL('../dist/config.js', import.meta.url).href;
  const mark = node('--input-type=module', '-e',
    `import { deleteSavedLane } from ${JSON.stringify(config)}; await deleteSavedLane('fixture-stopped-id');`);
  assert.equal(mark.status, 0, mark.stderr);

  const result = run(...summaryArgs);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    schemaVersion: 1, source: 'lane-manager', kind: 'saved-lane-summary',
    total: 2, fresh: 1, resume: 1, skipped: 2,
  });
  assert.doesNotMatch(result.stdout, /fixture-|56789|1234/);
  for (const [name, raw] of files) assert.equal(readFileSync(join(dir, name), 'utf8'), raw);
  // A directory with a .json extension cannot be loaded as a save.
  mkdirSync(join(dir, 'fixture-unreadable.json'));
  const plain = run(...summaryArgs);
  const explained = run(...summaryArgs, '--explain-skips');
  assert.equal(explained.status, 0, explained.stderr);
  assert.equal(plain.stderr, '');
  assert.equal(explained.stdout, plain.stdout);
  assert.deepEqual(JSON.parse(explained.stdout), {
    schemaVersion: 1, source: 'lane-manager', kind: 'saved-lane-summary',
    total: 2, fresh: 1, resume: 1, skipped: 3,
  });
  assert.match(explained.stderr, /^Skipped files: 1 duplicate, 1 invalid, 1 unreadable\./);
  assert.doesNotMatch(explained.stderr, /fixture-|lm-list-|\.json|EISDIR/);
  for (const [name, raw] of files) assert.equal(readFileSync(join(dir, name), 'utf8'), raw);
  const detailed = run('--list', '--json');
  assert.equal(detailed.status, 0, detailed.stderr);
  assert.match(detailed.stdout, /fixture-name|fixture-working-dir/);
});

test('summary requires read-only JSON inventory without per-lane options', t => {
  const { dir, run } = fixture(t);
  for (const args of [
    ['--summary'], ['--summary', '--json'], ['--summary', '--list'],
    ['--explain-skips'], ['--list', '--json', '--explain-skips'],
    ...[['--find', 'demo'], ['--recent', '1'], ['--restore-mode', 'fresh'], ['--check-cwd'], ['--details'], ['--usage'],
      ['--check-template', 'demo']].map(flags => [...summaryArgs, ...flags]),
  ]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--summary/);
  }
  const empty = run(...summaryArgs);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), {
    schemaVersion: 1, source: 'lane-manager', kind: 'saved-lane-summary',
    total: 0, fresh: 0, resume: 0, skipped: 0,
  });
  assert.equal(existsSync(dir), false);
  const explainedEmpty = run(...summaryArgs, '--explain-skips');
  assert.equal(explainedEmpty.status, 0, explainedEmpty.stderr);
  assert.equal(explainedEmpty.stdout, empty.stdout);
  assert.equal(explainedEmpty.stderr, '');
  assert.equal(existsSync(dir), false);
  mkdirSync(join(dir, '..'), { recursive: true });
  writeFileSync(dir, 'not a directory');
  const failed = run(...summaryArgs, '--explain-skips');
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, '');
  assert.match(failed.stderr, /Could not read saved lanes/);
  assert.doesNotMatch(failed.stderr, /lm-list-|ENOTDIR|node:fs/);
});
