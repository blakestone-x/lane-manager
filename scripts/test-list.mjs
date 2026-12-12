// Offline CLI regressions: isolated homes, no SDK sessions or credentials.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'lm-list-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, '.lane-manager', 'lanes');
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    cwd: home, encoding: 'utf8', timeout: 5000,
    env: { HOME: home, USERPROFILE: home },
  });
  return { dir, run };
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
