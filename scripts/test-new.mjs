// The command bar receives raw text, not arguments parsed by a shell.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleCommand } from '../dist/commands/handler.js';

function fixture() {
  const created = [];
  const manager = {
    createLane(options) {
      created.push(options);
      return { ...options, sessionId: 'synthetic' };
    },
  };
  return { created, run: input => handleCommand(input, manager) };
}

test('/new preserves a quoted working directory and surrounding options', async () => {
  const { created, run } = fixture();
  const windows = String.raw`C:\Work Files\Service  Notes`;
  assert.equal((await run(`/new docs "${windows}" --model sonnet`)).ok, true);
  assert.equal(created[0].cwd, windows);
  assert.equal(created[0].model, 'sonnet');
  assert.equal((await run('/new review -m opus "~/My Projects/docs"')).ok, true);
  assert.equal(created[1].cwd, '~/My Projects/docs');
  assert.equal(created[1].model, 'opus');
  assert.equal((await run("/new test ./O'Brien")).ok, true);
  assert.equal(created[2].cwd, "./O'Brien");
});

test('/new refuses ambiguous or unfinished paths before creating a lane', async () => {
  const { created, run } = fixture();
  for (const path of ['work folder', '"work folder', '"work"folder', '""', '"work" extra']) {
    const result = await run('/new docs ' + path);
    assert.equal(result.ok, false, path);
    assert.match(result.message, /directory/i);
  }
  assert.deepEqual(created, []);
});

test('/new refuses missing option values instead of starting with defaults or swallowing flags', async () => {
  const { created, run } = fixture();
  for (const flag of ['--template', '-t', '--model', '-m']) {
    for (const suffix of ['', ' --model opus', ' -t api', ' --no-bypass', ' ""', ' "  "', ' "unfinished']) {
      const input = '/new docs ' + flag + suffix;
      const result = await run(input);
      assert.equal(result.ok, false, input);
      assert.ok(result.message.includes(flag), result.message);
    }
  }
  assert.deepEqual(created, []);
});

test('/new passes quoted template names intact and keeps the directory separate', async () => {
  const { created, run } = fixture();
  assert.equal((await run('/new docs -t "API  review" "~/My Docs" -m "sonnet"')).ok, true);
  assert.equal(created[0].template, 'API  review');
  assert.equal(created[0].cwd, '~/My Docs');
  assert.equal(created[0].model, 'sonnet');
  assert.equal((await run('/new docs --template "-draft"')).ok, true);
  assert.equal(created[1].template, '-draft');
});

test('/new rejects option typos instead of opening a lane in that directory', async () => {
  const { created, run } = fixture();
  for (const input of ['/new docs --templat', '/new docs -x', '/new docs /work --templat']) {
    const result = await run(input);
    assert.equal(result.ok, false, input);
    assert.match(result.message, /unknown \/new option/i);
  }
  for (const input of ['/new --template docs', '/new -m sonnet']) {
    const result = await run(input);
    assert.equal(result.ok, false, input);
    assert.match(result.message, /lane name before options/i);
  }
  assert.deepEqual(created, []);

  assert.equal((await run('/new docs "./-work files"')).ok, true);
  assert.equal((await run('/new docs "--work"')).ok, true);
  assert.equal((await run('/new docs ./-draft')).ok, true);
  assert.deepEqual(created.map(lane => lane.cwd), ['./-work files', '--work', './-draft']);
});
