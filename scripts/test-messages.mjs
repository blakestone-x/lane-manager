// Capture command routing without starting any lanes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleCommand } from '../dist/commands/handler.js';

for (const [prefix, method, names] of [
  ['/send   docs', 'sendTo', ['docs']],
  ['/bridge\tapi  docs', 'bridge', ['api', 'docs']],
]) {
  test(`${method} preserves spacing inside a message`, async () => {
    const calls = [];
    const manager = {
      listLanes: () => names.map(name => ({ id: name, name })),
      [method](...args) { calls.push(args); return method === 'sendTo' ? 'sent' : true; },
    };
    const body = 'Compare "a  b" with "a b"\n\n    left\tright';
    assert.equal((await handleCommand(prefix + '   ' + body, manager)).ok, true);
    assert.deepEqual(calls, [[...names, body]]);
  });

  test(`${method} rejects missing or blank messages before routing`, async () => {
    for (const suffix of ['', '  \t\n']) {
      const result = await handleCommand(prefix + suffix, {});
      assert.equal(result.ok, false);
      assert.match(result.message, /^Usage:/);
    }
  });
}

test('ambiguous message endpoints never route, even when a name matches another ID', async () => {
  const calls = [];
  const manager = {
    listLanes: () => [
      { id: 'a', name: 'review' }, { id: 'b', name: 'review' },
      { id: 'c', name: 'a' }, { id: 'd', name: 'docs' },
    ],
    sendTo(...args) { calls.push(args); return 'sent'; },
    bridge(...args) { calls.push(args); return true; },
  };
  for (const command of [
    '/send review hello', '/send a hello', '/bridge review docs hello',
    '/bridge docs review hello', '/bridge a docs hello', '/bridge docs a hello',
  ]) {
    const result = await handleCommand(command, manager);
    assert.equal(result.ok, false, command);
    assert.match(result.message, /Ambiguous.*\/list.*--id/);
  }
  assert.deepEqual(calls, []);
  const body = 'check   these\n    lines';
  for (const prefix of ['/send --id a', '/bridge --ids a b', '/send docs', '/bridge b docs']) {
    assert.equal((await handleCommand(prefix + ' ' + body, manager)).ok, true, prefix);
  }
  assert.deepEqual(calls, [['a', body], ['a', 'b', body], ['d', body], ['b', 'd', body]]);
});

test('explicit message IDs require complete arguments and never fall back to names', async () => {
  const calls = [];
  const manager = {
    listLanes: () => [{ id: 'a', name: 'api' }, { id: 'd', name: 'docs' }],
    sendTo(...args) { calls.push(args); return 'sent'; },
    bridge(...args) { calls.push(args); return true; },
  };
  for (const command of [
    '/send --id a', '/bridge --ids a d   ', '/send --id api hello',
    '/bridge --ids a docs hello', '/bridge --ids api d hello',
  ]) assert.equal((await handleCommand(command, manager)).ok, false, command);
  assert.deepEqual(calls, []);
});
