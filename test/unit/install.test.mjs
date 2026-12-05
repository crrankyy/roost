import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const repo = new URL('..', new URL('..', import.meta.url)).pathname;
const run = (script, home) => {
  const env = { PATH: process.env.PATH, HOME: home };
  return spawnSync('bash', [script], { cwd: home, env, encoding: 'utf8' });
};

test('install.sh copies cli/roost.mjs into the installed skill from any cwd, and exits 0', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'roost-install-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const r = run(join(repo, 'scripts/install.sh'), home);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const installed = join(home, '.claude/skills/roost-report/bin/roost.mjs');
  assert.deepEqual(readFileSync(installed), readFileSync(join(repo, 'cli/roost.mjs')));
  assert.ok(existsSync(join(home, '.claude/skills/roost-report/SKILL.md')));
  assert.ok(existsSync(join(home, '.local/bin/roost')));
});

test('install.sh fails loudly, and installs nothing, when cli/roost.mjs is missing', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'roost-install-'));
  const scratch = mkdtempSync(join(tmpdir(), 'roost-repo-'));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(scratch, { recursive: true, force: true }); });
  cpSync(join(repo, 'scripts'), join(scratch, 'scripts'), { recursive: true });
  cpSync(join(repo, 'skill'), join(scratch, 'skill'), { recursive: true });
  const r = run(join(scratch, 'scripts/install.sh'), home);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /missing .*cli\/roost\.mjs/);
  assert.equal(existsSync(join(home, '.claude/skills/roost-report')), false);
});

const scratchRepo = (t, home) => {
  const scratch = mkdtempSync(join(tmpdir(), 'roost-repo-'));
  t.after(() => { spawnSync('chmod', ['-R', 'u+rwX', scratch]); rmSync(home, { recursive: true, force: true }); rmSync(scratch, { recursive: true, force: true }); });
  for (const d of ['scripts', 'skill', 'cli']) cpSync(join(repo, d), join(scratch, d), { recursive: true });
  return scratch;
};

test('install.sh fails loudly, and installs nothing, when SKILL.md is missing', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'roost-install-'));
  const scratch = scratchRepo(t, home);
  rmSync(join(scratch, 'skill/roost-report/SKILL.md'));
  const r = run(join(scratch, 'scripts/install.sh'), home);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /missing .*SKILL\.md/);
  assert.equal(existsSync(join(home, '.claude/skills/roost-report')), false);
});

const unreadable = { skip: process.getuid?.() === 0 ? 'root reads chmod 000 files and directories, so the copy cannot fail' : false };

test('install.sh exits non-zero when copying a skill file fails mid-install', unreadable, (t) => {
  const home = mkdtempSync(join(tmpdir(), 'roost-install-'));
  const scratch = scratchRepo(t, home);
  const file = join(scratch, 'skill/roost-report/references/gallery.html');
  chmodSync(file, 0o000);
  const r = run(join(scratch, 'scripts/install.sh'), home);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /Permission denied/);
});

test('install.sh exits non-zero when it cannot list a skill directory, rather than skipping its files', unreadable, (t) => {
  const home = mkdtempSync(join(tmpdir(), 'roost-install-'));
  const scratch = scratchRepo(t, home);
  const dir = join(scratch, 'skill/roost-report/references');
  chmodSync(dir, 0o000);
  const r = run(join(scratch, 'scripts/install.sh'), home);
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stderr, /Permission denied/);
});

test('upload-fonts.mjs finds the CLI from the repo and from the installed skill', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'roost-fonts-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  assert.equal(run(join(repo, 'scripts/install.sh'), home).status, 0);
  for (const script of [join(repo, 'skill/roost-report/scripts/upload-fonts.mjs'), join(home, '.claude/skills/roost-report/scripts/upload-fonts.mjs')]) {
    const r = spawnSync(process.execPath, [script], { cwd: home, env: { PATH: process.env.PATH, HOME: home }, encoding: 'utf8' });
    assert.equal(r.status, 1, script);
    assert.match(r.stderr, /Set ROOST_URL/, script);
  }
});
