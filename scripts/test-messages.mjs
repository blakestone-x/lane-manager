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
    const manager = { [method](...args) { calls.push(args); return true; } };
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
