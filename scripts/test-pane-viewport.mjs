// Render the actual Ink UI with synthetic lanes and no agent process or filesystem state.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import React from 'react';
import { render } from 'ink';
import { App } from '../dist/ui/app.js';

test('commands preserve lane input through cancellation, resize and removal', async t => {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  const lanes = 'ABCDE'.split('').map(name => ({
    id: name, name, cwd: '/synthetic/lane-' + name, tokens, status: 'idle', messages: [],
  }));
  let active = lanes[0];
  const sent = [];
  const manager = Object.assign(new EventEmitter(), {
    listLanes: () => lanes.slice(),
    getActiveLane: () => active,
    getTotalTokens: () => tokens,
    sendTo: (id, message) => sent.push([id, message]),
    setActiveLane(id) {
      const next = lanes.find(lane => lane.id === id);
      if (!next) return false;
      active = next;
      this.emit('active-changed', active.id);
      return true;
    },
  });

  let frame = '';
  const stdout = Object.assign(new Writable({
    write(chunk, encoding, finish) { frame = chunk.toString(); finish(); },
  }), { columns: 143, rows: 30 });
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin });
  const app = render(React.createElement(App, { manager }), {
    stdout, stdin, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  t.after(() => { app.unmount(); stdin.destroy(); });
  const seen = async pattern => {
    for (let i = 0; i < 50 && !pattern.test(frame); i++) await delay(10);
    assert.match(frame, pattern);
  };

  await seen(/\/synthetic\/lane-A/);
  assert.doesNotMatch(frame, /\/synthetic\/lane-E/);

  for (let i = 0; i < 50 && !manager.listenerCount('active-changed'); i++) await delay(10);
  assert.ok(manager.listenerCount('active-changed'));
  stdin.write('/');
  await seen(/ESC cancel/);
  stdin.write('switch E');
  await seen(/\/switch E/);
  stdin.write('\r');
  await seen(/focus: E/);
  await seen(/message this lane/);
  assert.match(frame, /\/synthetic\/lane-E/);
  stdin.write('synthetic message');
  await delay(35);
  stdin.write('\r');
  for (let i = 0; i < 50 && !sent.length; i++) await delay(10);
  assert.deepEqual(sent, [['E', 'synthetic message']]);

  stdin.write('/');
  await seen(/ESC cancel/);
  stdin.write('status');
  await seen(/\/status/);
  stdin.write('\r');
  await seen(/tokens: in=0 out=0/);
  await seen(/message this lane/);
  assert.match(frame, /5 lanes \| idle:5/);

  // Cancelling command mode must not leave a slash in the lane's draft.
  stdin.write('/');
  await seen(/ESC cancel/);
  stdin.write('\x1b');
  await seen(/Tab switch/);
  await seen(/message this lane/);
  stdin.write('route');
  await seen(/› route/);
  stdin.write('/');
  await seen(/› route\//);
  assert.doesNotMatch(frame, /ESC cancel/);
  stdin.write('path');
  await seen(/› route\/path/);
  stdin.write('\r');
  for (let i = 0; i < 50 && sent.length < 2; i++) await delay(10);
  assert.deepEqual(sent[1], ['E', 'route/path']);

  stdout.columns = 100; // two panes now; E should remain in view
  stdout.emit('resize');
  await seen(/panes 4-5\/5/);
  assert.match(frame, /\/synthetic\/lane-E/);

  active = lanes[0];
  lanes.splice(1, 4);
  manager.emit('lanes-changed');
  await seen(/\/synthetic\/lane-A/);
  assert.match(frame, /panes 1-1\/1/);

  active = undefined;
  lanes.splice(0, lanes.length);
  manager.emit('lanes-changed');
  await seen(/No lanes yet/);
  stdin.write('/');
  await seen(/ESC cancel/);
  await seen(/cmd › \//);
});

for (const [kind, earlier] of [
  ['short lines', Array.from({ length: 9 }, (_, i) => `line-${i}`).join('\n')],
  ['wide code and a blank row', 'line-0\n' + '界'.repeat(90) + '\n\nend of code'],
]) {
  test(`a transcript with ${kind} does not overlap recent replies`, async t => {
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
    const messages = [
      { role: 'assistant', content: earlier },
      { role: 'user', content: 'One quick follow-up' },
      { role: 'assistant', content: 'Newest reply is visible' },
    ];
    const lane = { id: 'a', name: 'Docs', cwd: '/synthetic', tokens, status: 'idle', messages };
    const manager = Object.assign(new EventEmitter(), {
      listLanes: () => [lane],
      getActiveLane: () => lane,
      getTotalTokens: () => tokens,
    });
    let frame = '';
    const stdout = Object.assign(new Writable({
      write(chunk, encoding, finish) { frame = chunk.toString(); finish(); },
    }), { columns: 100, rows: 23 });
    const stdin = Object.assign(new PassThrough(), {
      isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin,
    });
    const app = render(React.createElement(App, { manager }), {
      stdout, stdin, debug: true, patchConsole: false, exitOnCtrlC: false,
    });
    t.after(() => { app.unmount(); stdin.destroy(); });
    for (let i = 0; i < 50 && !/Newest reply is visible/.test(frame); i++) await delay(10);
    assert.match(frame, /Newest reply is visible/);
    assert.match(frame, /One quick follow-up/);
    assert.doesNotMatch(frame, /line-0/);
    assert.match(frame, /message this lane/);

    // Earlier messages are only omitted from the small viewport.
    for (let i = 0; i < 50 && !manager.listenerCount('event'); i++) await delay(10);
    assert.ok(manager.listenerCount('event'));
    stdout.rows = 39;
    stdout.emit('resize');
    for (let i = 0; i < 50 && !/line-0/.test(frame); i++) await delay(10);
    assert.match(frame, /line-0/);
    assert.match(frame, /Newest reply is visible/);
  });
}

test('Escape recovers a parked lane draft after a long command notice', async t => {
  const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 };
  const lanes = ['Docs', 'Notes'].map(name => ({
    id: name, name, cwd: '/synthetic/' + name, tokens, status: 'idle', messages: [],
  }));
  let active = lanes[0];
  const sent = [];
  const manager = Object.assign(new EventEmitter(), {
    listLanes: () => lanes,
    getActiveLane: () => active,
    getTotalTokens: () => tokens,
    setActiveLane(id) {
      active = lanes.find(lane => lane.id === id);
      this.emit('active-changed', active.id);
    },
    sendTo: (id, message) => sent.push([id, message]),
  });
  let frame = '';
  const stdout = Object.assign(new Writable({
    write(chunk, encoding, finish) { frame = chunk.toString(); finish(); },
  }), { columns: 110, rows: 23 });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true, setRawMode: () => stdin, ref: () => stdin, unref: () => stdin,
  });
  const app = render(React.createElement(App, { manager }), {
    stdout, stdin, debug: true, patchConsole: false, exitOnCtrlC: false,
  });
  t.after(() => { app.unmount(); stdin.destroy(); });
  const seen = async pattern => {
    for (let i = 0; i < 50 && !pattern.test(frame); i++) await delay(10);
    assert.match(frame, pattern);
  };
  for (let i = 0; i < 50 && !manager.listenerCount('active-changed'); i++) await delay(10);
  assert.ok(manager.listenerCount('active-changed'));

  stdin.write('parked draft');
  await seen(/› parked draft/);
  stdin.write('\t');
  await seen(/focus: Notes/);
  stdin.write('/');
  await seen(/ESC cancel/);
  stdin.write('help');
  await seen(/cmd › \/help/);
  stdin.write('\r');
  await seen(/Commands:/);
  assert.match(frame, /ESC dismiss notice[\s\S]*Commands:/);
  assert.doesNotMatch(frame, /\/synthetic\/Notes|message this lane/);
  // Escape first cancels pending command input, not the prior result.
  stdin.write('/');
  await seen(/ESC cancel/);
  stdin.write('not-a-command');
  await delay(25); // Command input itself can be below the visible notice.
  stdin.write('\x1b');
  await seen(/ESC dismiss notice[\s\S]*Commands:/);
  stdin.write('\t');
  await seen(/focus: Docs/);
  stdin.write('\x1b');
  await seen(/› parked draft/);
  assert.doesNotMatch(frame, /Commands:/);
  stdin.write('\r');
  for (let i = 0; i < 50 && !sent.length; i++) await delay(10);
  assert.deepEqual(sent, [['Docs', 'parked draft']]);
});
