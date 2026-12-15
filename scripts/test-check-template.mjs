// Compiled CLI, synthetic home and working tree. No credentials or agent session.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'lm-check-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, 'projects');
  mkdirSync(cwd);
  const config = join(home, '.lane-manager');
  const write = data => {
    mkdirSync(config, { recursive: true });
    writeFileSync(join(config, 'templates.json'), data);
  };
  const cli = fileURLToPath(new URL('../dist/index.js', import.meta.url));
  const check = (...args) => {
    const result = spawnSync(process.execPath, [cli, '--check-template', 'docs', ...args], {
      cwd, encoding: 'utf8', timeout: 5000, env: { HOME: home, USERPROFILE: home },
    });
    assert.equal(existsSync(join(config, 'lanes')), false);
    assert.doesNotMatch(result.stdout + result.stderr, /PROMPT_SENTINEL/);
    return result;
  };
  return { home, cwd, config, write, check };
}

test('template check resolves home and relative paths without printing prompts', t => {
  const { home, cwd, write, check } = fixture(t);
  mkdirSync(join(cwd, 'docs site'));
  write(JSON.stringify([{ name: 'docs', cwd: '~/projects', systemPrompt: 'PROMPT_SENTINEL' }]));
  const fromHome = check();
  assert.equal(fromHome.status, 0, fromHome.stderr);
  assert.ok(fromHome.stdout.includes(join(home, 'projects')));
  assert.match(fromHome.stdout, /System prompt: yes/);
  write(JSON.stringify([{ name: 'docs', cwd: 'docs site' }]));
  const relative = check();
  assert.equal(relative.status, 0, relative.stderr);
  assert.ok(relative.stdout.includes(join(cwd, 'docs site')));
  assert.match(relative.stdout, /System prompt: no/);
});

test('missing, invalid and ambiguous templates never open the UI', t => {
  const { config, write, check } = fixture(t);
  const missing = check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /templates.json/);
  assert.equal(existsSync(config), false);
  write('[{"systemPrompt":"PROMPT_SENTINEL",');
  assert.match(check().stderr, /Invalid JSON/);
  write(JSON.stringify([{ name: 'docs', cwd: '.' }, { name: 'docs', cwd: '~' }]));
  assert.match(check().stderr, /Duplicate template/);
  write(JSON.stringify([{ name: 'docs', cwd: '.', systemPrompt: ['PROMPT_SENTINEL'] }]));
  assert.match(check().stderr, /string systemPrompt/);
  write(JSON.stringify([{ name: 'docs', cwd: '.' }]));
  assert.equal(check('--list').status, 1);
});

test('template check distinguishes a missing directory from a file', t => {
  const { cwd, write, check } = fixture(t);
  write(JSON.stringify([{ name: 'docs', cwd: 'missing' }]));
  assert.equal(check().status, 1);
  assert.match(check().stderr, /does not exist/);
  assert.equal(existsSync(join(cwd, 'missing')), false);
  writeFileSync(join(cwd, 'missing'), 'ordinary file');
  assert.match(check().stderr, /not a directory/);
});

test('the launcher checks relative templates from the calling directory', t => {
  const { home, cwd, config, write, check } = fixture(t);
  const windows = process.platform === 'win32';
  const launcher = fileURLToPath(new URL(windows ? './launch.bat' : './launch.sh', import.meta.url));
  // Never trigger the launcher's first-run npm install in an offline test.
  assert.ok(existsSync(fileURLToPath(new URL('../dist/index.js', import.meta.url))));
  const launch = () => spawnSync(windows ? 'cmd.exe' : 'bash', windows
    ? ['/d', '/s', '/c', `""${launcher}" --check-template docs"`]
    : [launcher, '--check-template', 'docs'], {
    windowsVerbatimArguments: windows,
    cwd, encoding: 'utf8', timeout: 5000,
    env: { HOME: home, USERPROFILE: home, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  });
  mkdirSync(join(cwd, 'docs site'));
  write(JSON.stringify([{ name: 'docs', cwd: 'docs site' }]));
  const direct = check();
  assert.equal(direct.status, 0, direct.stderr);
  const result = launch();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, direct.stdout);
  // A directory in the package isn't proof it exists in the caller's project.
  write(JSON.stringify([{ name: 'docs', cwd: 'dist' }]));
  const missing = launch();
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr, check().stderr);
  assert.equal(existsSync(join(config, 'lanes')), false);
});

test('JSON preflight emits only the resolved directory and prompt flag on success', t => {
  const { cwd, write, check } = fixture(t);
  const dir = 'docs site';
  mkdirSync(join(cwd, dir));
  for (const systemPrompt of [undefined, '', 'PROMPT_SENTINEL']) {
    write(JSON.stringify([{ name: 'docs', cwd: dir, systemPrompt, description: 'not exported' }]));
    const result = check('--json');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout), { cwd: join(cwd, dir), hasPrompt: Boolean(systemPrompt) });
  }
});

test('JSON preflight keeps failures off stdout and rejects list-only options', t => {
  const { write, check } = fixture(t);
  write(JSON.stringify([{ name: 'docs', cwd: 'missing', systemPrompt: 'PROMPT_SENTINEL' }]));
  for (const [args, error] of [
    [[], /does not exist/],
    [['--usage'], /requires --list/],
    [['--list'], /cannot be combined/],
  ]) {
    const result = check('--json', ...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, error);
  }
});

test('preflight rejects damaged prompt bytes but accepts a literal replacement character', t => {
  const { write, check } = fixture(t);
  const prefix = '\uFEFF[{"name":"docs","cwd":".","systemPrompt":"PROMPT_SENTINEL';
  const suffix = '"}]';
  write(Buffer.concat([Buffer.from(prefix), Buffer.from([0xff]), Buffer.from(suffix)]));
  const invalid = check('--json');
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /Invalid UTF-8/);

  write(prefix + '\uFFFD' + suffix);
  const repaired = check('--json');
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(JSON.parse(repaired.stdout).hasPrompt, true);
});
