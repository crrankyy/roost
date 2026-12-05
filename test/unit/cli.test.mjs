import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import {
  EXIT, KINDS, filingProblem, globToRegex, lint, listFiles, mask, normaliseRemote, parseArgs, readFiling, resolveProject, scanSecrets, slugify,
} from '../../cli/roost.mjs';
import { expected, page } from '../fixtures/filing.mjs';

const fx = (name) => listFiles(join('test/fixtures', name));
const rules = (list) => [...new Set(list.map((x) => x.rule))].sort();

test('kinds match the Worker', () => {
  const src = readFileSync('src/model.ts', 'utf8');
  const worker = [...src.match(/KINDS = \[([\s\S]*?)\]/)[1].matchAll(/'([a-z]+)'/g)].map((m) => m[1]);
  assert.deepEqual(KINDS, worker);
});

test('parseArgs', () => {
  assert.deepEqual(parseArgs(['dir', '--kind', 'plan', '--dry-run', '--tags=a,b', '--json']), {
    pos: ['dir'], flags: { kind: 'plan', 'dry-run': true, tags: 'a,b', json: true },
  });
});

test('normaliseRemote', () => {
  for (const r of ['git@github.com:Me/Payments-API.git', 'https://github.com/me/payments-api', 'https://tok@github.com/me/payments-api.git/', 'ssh://git@github.com/me/payments-api.git']) {
    assert.equal(normaliseRemote(r), 'github.com/me/payments-api', r);
  }
  assert.equal(normaliseRemote('ssh://git@host:2222/x/y.git'), 'host:2222/x/y');
});

test('globToRegex', () => {
  const re = globToRegex('~/work/payments*');
  assert.ok(re.test(join(homedir(), 'work/payments-api')));
  assert.ok(re.test(join(homedir(), 'work/payments-api/src')));
  assert.ok(!re.test(join(homedir(), 'work/other')));
  assert.ok(globToRegex('/a/**/c').test('/a/b/x/c'));
});

test('resolveProject: remote beats path; monorepo splits by path; none otherwise', () => {
  const p = (id, remotes, paths, status = 'active') => ({ id, title: id, description: '', match: { remotes, paths, keywords: [] }, status });
  const reg = { projects: [p('pay', ['github.com/me/pay'], []), p('web', [], ['/src/web*']), p('mono-a', ['github.com/me/mono'], ['/m/a']), p('mono-b', ['github.com/me/mono'], ['/m/b']), p('old', ['github.com/me/old'], [], 'archived')] };
  assert.equal(resolveProject(reg, '/x', 'git@github.com:me/pay.git').match, 'remote');
  assert.equal(resolveProject(reg, '/src/web-app', '').project, 'web');
  assert.equal(resolveProject(reg, '/m/b/pkg', 'https://github.com/me/mono').project, 'mono-b');
  assert.equal(resolveProject(reg, '/x', 'github.com/me/old').match, 'none');
  assert.equal(resolveProject(reg, '/nowhere', '').project, null);
});

test('slugify', () => {
  assert.equal(slugify('Why refresh tokens expire early!'), 'why-refresh-tokens-expire-early');
  assert.equal(slugify('Rosé  Pine — v2'), 'rose-pine-v2');
  assert.ok(slugify('x'.repeat(80)).length <= 60);
});

test('filing: read from the page, the same way the Worker reads it', () => {
  assert.deepEqual(readFiling(page()), expected);
  assert.equal(readFiling(page({ stream: 'perf' })).stream, 'perf');
  assert.equal(readFiling('<html><title>x</title></html>'), null);
  assert.equal(filingProblem(readFiling(page())), '');
  assert.match(filingProblem(readFiling(page({ kind: 'research' }))), /report:kind is "research"/);
  assert.match(filingProblem(readFiling(page({ project: 'Payments API' }))), /not a project id/);
  assert.match(filingProblem(readFiling(page({ date: '17 Nov' }))), /YYYY-MM-DD/);
  assert.match(filingProblem(null), /no report:kind/);
});

test('lint: a good report has no errors or warnings', () => {
  const r = lint(fx('good'));
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.warnings, []);
});

test('lint: blocking rules', () => {
  const r = lint(fx('bad'));
  assert.deepEqual(rules(r.errors), ['filing', 'host-slot', 'local-path', 'reserved-rh']);
  assert.equal(r.errors.filter((e) => e.rule === 'local-path').length, 4);
  assert.deepEqual(rules(r.warnings), ['external-fetch', 'no-viewport', 'raw-colour-svg']);
  assert.deepEqual(rules(lint([]).errors), ['missing-index']);
});

test('lint: an embedded font blocks the publish; the served fonts are allowed', () => {
  const files = [{ path: 'index.html', abs: 'test/fixtures/embedded-font/index.html', size: 1 }];
  assert.deepEqual(rules(lint(files).errors), ['embedded-font']);
  assert.deepEqual(lint(fx('good')).errors, [], '/_fonts/v1/ links pass');
});

test('lint: size limits', () => {
  const files = [{ path: 'index.html', abs: 'test/fixtures/good/index.html', size: 100 }, { path: 'assets/big.bin', abs: '', size: 3 * 1024 * 1024 }, { path: 'assets/huge.bin', abs: '', size: 11 * 1024 * 1024 }];
  const r = lint(files);
  assert.deepEqual(rules(r.errors), ['size']);
  assert.deepEqual(rules(r.warnings), ['big-file']);
  const total = Array.from({ length: 3 }, (_, i) => ({ path: `a${i}.bin`, abs: '', size: 9 * 1024 * 1024 }));
  assert.ok(lint([files[0], ...total]).errors.some((e) => e.rule === 'size' && e.file === ''));
});

test('secrets: finds and masks, skips allowed emails', () => {
  const f = scanSecrets(fx('leaky'));
  const kinds = [...new Set(f.map((x) => x.kind))].sort();
  assert.deepEqual(kinds, ['aws-access-key', 'dotenv-secret', 'email', 'github-token', 'home-path', 'private-key']);
  const aws = f.find((x) => x.kind === 'aws-access-key');
  assert.deepEqual(aws, { file: 'index.html', line: 4, kind: 'aws-access-key', masked: '••••MPLE' });
  assert.ok(!f.some((x) => x.masked.includes('AKIA')));
  assert.equal(scanSecrets(fx('leaky'), { allowEmails: ['someone@company.io'] }).filter((x) => x.kind === 'email').length, 0);
  assert.equal(mask('abcdef'), '••••cdef');
});

test('secrets: no false positives on the design system or the reference report', () => {
  const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [{ path: n, abs: join(d, n), size: statSync(join(d, n)).size }]));
  const files = [...walk('docs/design-system').filter((f) => !f.path.endsWith('.min.js') && f.path !== 'bundle.js'), { path: 'index.html', abs: 'docs/reference/memory-research.html', size: 1 }];
  const found = scanSecrets(files);
  assert.deepEqual(found.map((x) => `${x.abs ?? ''}${x.file}:${x.line} ${x.kind} ${x.masked}`), []);
});

test('secrets: every file is scanned whatever its name, unless it is binary', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-leaky-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'leak.log'), `push failed with ghp_${'x7Kq2Lm9Pz'.repeat(4)}\n`);
  writeFileSync(join(dir, 'id.pem'), '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----\n');
  writeFileSync(join(dir, 'cfg.toml'), '[db]\npassword = "q8Zr4Tn1Wx6Vb3Kc9Hy2Lp5Mf7Gd0Sj4Ae"\n');
  writeFileSync(join(dir, 'NOTES'), 'deploy key AKIAIOSFODNN7EXAMPLE\n');
  writeFileSync(join(dir, 'core'), Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]), Buffer.from(' AKIAIOSFODNN7EXAMPLE\n')]));
  const flagged = [...new Set(scanSecrets(listFiles(dir)).map((x) => x.file))].sort();
  assert.deepEqual(flagged, ['NOTES', 'cfg.toml', 'id.pem', 'leak.log']);
});

test('listFiles: a link inside the folder is listed; one that leaves it, or leads nowhere, is refused', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'roost-links-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'outside.txt'), 'not for publishing');
  mkdirSync(join(root, 'reportx'));
  writeFileSync(join(root, 'reportx', 'sibling.txt'), 'not for publishing either');
  const report = (name, link) => {
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, 'index.html'), '<title>x</title>');
    symlinkSync(link, join(dir, 'notes.txt'));
    return dir;
  };
  assert.deepEqual(listFiles(report('inside', 'index.html')).map((f) => f.path), ['index.html', 'notes.txt']);
  assert.throws(() => listFiles(report('report', '../outside.txt')), { exitCode: EXIT.invalid });
  assert.throws(() => listFiles(report('repor', '../reportx/sibling.txt')), { exitCode: EXIT.invalid });
  assert.throws(() => listFiles(report('dangling', 'missing.txt')), { exitCode: EXIT.invalid });
});

test('lint: the skill\'s samples, built, have no blocking errors', () => {
  const r = lint([{ path: 'index.html', abs: 'test/fixtures/built-sample/index.html', size: 1 }]);
  assert.deepEqual(r.errors, []);
});

test('ntfy request carries metadata only and tags by need', async () => {
  const { ntfyRequest } = await import('../../cli/roost.mjs');
  const cfg = { ntfyServer: 'https://ntfy.sh', ntfyTopic: 'roost-abc' };
  const r = ntfyRequest(cfg, { title: 'Rosé report', project: 'Payments API', kind: 'audit', url: 'https://x/p/a/r/b/', needsYou: true });
  assert.equal(r.url, 'https://ntfy.sh/roost-abc');
  assert.equal(r.init.headers.Tags, 'needs-you');
  assert.equal(r.init.headers.Click, 'https://x/p/a/r/b/');
  assert.match(r.init.headers.Title, /^=\?UTF-8\?B\?/);
  assert.equal(r.init.body, 'Payments API · audit · needs you');
  assert.equal(ntfyRequest(cfg, { title: 'Plain', project: 'P', kind: 'plan', url: 'u', needsYou: false }).init.headers.Tags, 'published');
});

test('upload key: the same id and files give the same key in any order; any change gives a new one', async () => {
  const { uploadKey } = await import('../../cli/roost.mjs');
  const id = '2026-12-06-retry';
  const files = [{ path: 'index.html', sha256: 'a'.repeat(64) }, { path: 'assets/x.svg', sha256: 'b'.repeat(64) }];
  const key = uploadKey(id, files);
  assert.equal(key, createHash('sha256').update(`${id}\nassets/x.svg\t${'b'.repeat(64)}\nindex.html\t${'a'.repeat(64)}\n`).digest('hex'));
  assert.equal(uploadKey(id, [...files].reverse()), key);
  assert.notEqual(uploadKey('2026-12-06-other', files), key);
  assert.notEqual(uploadKey(id, [{ ...files[0], path: 'main.html' }, files[1]]), key);
  assert.notEqual(uploadKey(id, [{ ...files[0], sha256: 'c'.repeat(64) }, files[1]]), key);
});

async function fakeRoost(t, answer, extraEnv = {}) {
  const seen = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const hit = { method: req.method, url: req.url, body };
    seen.push(hit);
    const answered = answer(hit, seen);
    if (answered === 'drop') return req.socket.destroy();
    const [status, data, headers = {}] = answered;
    res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(data));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => server.close(r)));
  const home = mkdtempSync(join(tmpdir(), 'roost-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: home, ROOST_URL: `http://127.0.0.1:${server.address().port}`, ...extraEnv };
  const roost = (...args) => new Promise((resolve) => {
    execFile(process.execPath, ['cli/roost.mjs', ...args, '--json'], { env }, (err, stdout) => resolve({ code: err ? err.code : 0, out: JSON.parse(stdout) }));
  });
  return { seen, roost };
}

test('requests: a GET that meets 5xx is retried until it succeeds', async (t) => {
  const { seen, roost } = await fakeRoost(t, (_hit, all) => (all.length < 3 ? [503, {}] : [200, { projects: [] }]));
  const r = await roost('project', 'list');
  assert.equal(r.code, EXIT.ok);
  assert.deepEqual(seen.map((h) => `${h.method} ${h.url}`), ['GET /api/registry', 'GET /api/registry', 'GET /api/registry']);
});

test('requests: a stream change that meets 5xx is sent once and fails', async (t) => {
  const { seen, roost } = await fakeRoost(t, () => [503, { error: { code: 'internal' } }]);
  const r = await roost('stream', 'create', 'alpha', 'perf');
  assert.equal(r.code, EXIT.failure);
  assert.equal(r.out.error.status, 503);
  assert.deepEqual(seen.map((h) => `${h.method} ${h.url}`), ['POST /api/stream/alpha/perf']);
});

test('requests: a GET whose connection drops is retried until it succeeds', async (t) => {
  const { seen, roost } = await fakeRoost(t, (_hit, all) => (all.length < 3 ? 'drop' : [200, { projects: [] }]));
  const r = await roost('project', 'list');
  assert.equal(r.code, EXIT.ok);
  assert.equal(seen.length, 3);
});

test('requests: a stream change whose connection drops is sent once and fails', async (t) => {
  const { seen, roost } = await fakeRoost(t, () => 'drop');
  const r = await roost('stream', 'create', 'alpha', 'perf');
  assert.equal(r.code, EXIT.failure);
  assert.equal(r.out.error.code, 'network');
  assert.deepEqual(seen.map((h) => `${h.method} ${h.url}`), ['POST /api/stream/alpha/perf']);
});

test('publish: a begin that meets 5xx is retried with the same upload key', async (t) => {
  const { uploadKey } = await import('../../cli/roost.mjs');
  let begins = 0;
  const { seen, roost } = await fakeRoost(t, ({ method, url, body }) => {
    if (url === '/api/registry') return [200, { projects: [{ id: 'alpha', title: 'Alpha', description: '', match: { remotes: [], paths: [], keywords: [] }, status: 'active' }] }];
    if (url === '/api/manifest/alpha') return [200, { project: 'alpha', streams: [], reports: [] }];
    if (url === '/api/publish') {
      if (++begins === 1) return [503, {}];
      const b = JSON.parse(body);
      return [201, { upload: b.upload, id: b.id, version: 1, put_base: `/api/publish/alpha/${b.id}/1/${b.upload}/` }];
    }
    if (method === 'PUT') return [200, { ok: true }];
    if (url.endsWith('/commit')) return [200, { url: '/p/alpha/r/x/', version: 1, state: 'live', triage: false }];
    return [404, {}];
  });
  const r = await roost('publish', 'test/fixtures/good', '--confirmed');
  assert.equal(r.code, EXIT.ok, JSON.stringify(r.out));
  const sent = seen.filter((h) => h.url === '/api/publish').map((h) => JSON.parse(h.body));
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map((b) => b.upload), [sent[0].upload, sent[0].upload]);
  assert.match(String(sent[0].upload), /^[0-9a-f]{64}$/);
  assert.equal(sent[0].upload, uploadKey(sent[0].id, sent[0].files));
});

test('publish: each file PUT and the commit that meet 5xx are retried', async (t) => {
  const { seen, roost } = await fakeRoost(t, ({ method, url, body }, all) => {
    const first = all.filter((h) => h.method === method && h.url === url).length === 1;
    if (url === '/api/registry') return [200, { projects: [{ id: 'alpha', title: 'Alpha', description: '', match: { remotes: [], paths: [], keywords: [] }, status: 'active' }] }];
    if (url === '/api/manifest/alpha') return [200, { project: 'alpha', streams: [], reports: [] }];
    if (url === '/api/publish') {
      const b = JSON.parse(body);
      return [201, { upload: b.upload, id: b.id, version: 1, put_base: `/api/publish/alpha/${b.id}/1/${b.upload}/` }];
    }
    if (first) return [503, {}];
    if (method === 'PUT') return [200, { ok: true }];
    if (url.endsWith('/commit')) return [200, { url: '/p/alpha/r/x/', version: 1, state: 'live', triage: false }];
    return [404, {}];
  });
  const r = await roost('publish', 'test/fixtures/good', '--confirmed');
  assert.equal(r.code, EXIT.ok, JSON.stringify(r.out));
  const count = (pred) => seen.filter(pred).length;
  const puts = [...new Set(seen.filter((h) => h.method === 'PUT').map((h) => h.url))];
  assert.ok(puts.length >= 2);
  for (const u of puts) assert.equal(count((h) => h.method === 'PUT' && h.url === u), 2, u);
  assert.equal(count((h) => h.url.endsWith('/commit')), 2);
});

test('publish: a commit that keeps meeting 5xx is sent three times, by its own loop', async (t) => {
  const { seen, roost } = await fakeRoost(t, ({ method, url, body }) => {
    if (url === '/api/registry') return [200, { projects: [{ id: 'alpha', title: 'Alpha', description: '', match: { remotes: [], paths: [], keywords: [] }, status: 'active' }] }];
    if (url === '/api/manifest/alpha') return [200, { project: 'alpha', streams: [], reports: [] }];
    if (url === '/api/publish') {
      const b = JSON.parse(body);
      return [201, { upload: b.upload, id: b.id, version: 1, put_base: `/api/publish/alpha/${b.id}/1/${b.upload}/` }];
    }
    if (method === 'PUT') return [200, { ok: true }];
    return [503, {}];
  });
  const r = await roost('publish', 'test/fixtures/good', '--confirmed');
  assert.equal(r.code, EXIT.failure);
  assert.equal(seen.filter((h) => h.url.endsWith('/commit')).length, 3);
});

const publishUntilCommit = (commit) => ({ method, url, body }) => {
  if (url === '/api/registry') return [200, { projects: [{ id: 'alpha', title: 'Alpha', description: '', match: { remotes: [], paths: [], keywords: [] }, status: 'active' }] }];
  if (url === '/api/manifest/alpha') return [200, { project: 'alpha', streams: [], reports: [] }];
  if (url === '/api/publish') {
    const b = JSON.parse(body);
    return [201, { upload: b.upload, id: b.id, version: 1, put_base: `/api/publish/alpha/${b.id}/1/${b.upload}/` }];
  }
  if (method === 'PUT') return [200, { ok: true }];
  if (url.endsWith('/commit')) return commit();
  return [404, {}];
};

test('publish: a commit the server rejects with a 4xx is sent once and fails', async (t) => {
  const { seen, roost } = await fakeRoost(t, publishUntilCommit(() => [422, { error: { code: 'missing_files', message: 'Not uploaded: index.html' } }]));
  const r = await roost('publish', 'test/fixtures/good', '--confirmed');
  assert.equal(r.code, EXIT.failure);
  assert.equal(r.out.error.code, 'missing_files');
  assert.equal(seen.filter((h) => h.url.endsWith('/commit')).length, 1);
});

test('publish: a commit answer that says index_stale does not make the CLI call /api/reindex', async (t) => {
  const { seen, roost } = await fakeRoost(t, publishUntilCommit(() => [200, { url: '/p/alpha/r/x/', version: 1, state: 'live', triage: false, index_stale: true }]));
  const r = await roost('publish', 'test/fixtures/good', '--confirmed');
  assert.equal(r.code, EXIT.ok, JSON.stringify(r.out));
  assert.deepEqual(seen.filter((h) => h.url === '/api/reindex'), []);
});

test('publish: a commit the server rejects with a 400 is sent once and fails', async (t) => {
  const { seen, roost } = await fakeRoost(t, publishUntilCommit(() => [400, { error: { code: 'invalid', message: 'Bad commit' } }]));
  const r = await roost('publish', 'test/fixtures/good', '--confirmed');
  assert.equal(r.code, EXIT.failure);
  assert.equal(r.out.error.code, 'invalid');
  assert.equal(seen.filter((h) => h.url.endsWith('/commit')).length, 1);
});

for (const [status, code] of [[409, 'not_pending'], [422, 'cas_exhausted']]) {
  test(`publish: a commit answered ${status} ${code} is sent once and fails`, async (t) => {
    const { seen, roost } = await fakeRoost(t, publishUntilCommit(() => [status, { error: { code, message: code } }]));
    const r = await roost('publish', 'test/fixtures/good', '--confirmed');
    assert.equal(r.code, EXIT.failure);
    assert.equal(r.out.error.code, code);
    assert.equal(seen.filter((h) => h.url.endsWith('/commit')).length, 1);
  });
}

test('publish: a commit the Worker answers with 500 internal is retried and succeeds', async (t) => {
  let commits = 0;
  const { seen, roost } = await fakeRoost(t, publishUntilCommit(() => (++commits === 1
    ? [500, { error: { code: 'internal', message: 'internal' } }]
    : [200, { url: '/p/alpha/r/x/', version: 1, state: 'live', triage: false }])));
  const r = await roost('publish', 'test/fixtures/good', '--confirmed');
  assert.equal(r.code, EXIT.ok, JSON.stringify(r.out));
  assert.equal(seen.filter((h) => h.url.endsWith('/commit')).length, 2);
});

test('publish: a commit that meets manifest contention (409 cas_exhausted) is retried and succeeds', async (t) => {
  let commits = 0;
  const { seen, roost } = await fakeRoost(t, publishUntilCommit(() => (++commits === 1
    ? [409, { error: { code: 'cas_exhausted', message: 'Too many concurrent writes' } }]
    : [200, { url: '/p/alpha/r/x/', version: 1, state: 'live', triage: false }])));
  const r = await roost('publish', 'test/fixtures/good', '--confirmed');
  assert.equal(r.code, EXIT.ok, JSON.stringify(r.out));
  assert.equal(seen.filter((h) => h.url.endsWith('/commit')).length, 2);
});

test('publish: a commit whose connection drops is retried and succeeds', async (t) => {
  let commits = 0;
  const { seen, roost } = await fakeRoost(t, publishUntilCommit(() => (++commits === 1
    ? 'drop'
    : [200, { url: '/p/alpha/r/x/', version: 1, state: 'live', triage: false }])));
  const r = await roost('publish', 'test/fixtures/good', '--confirmed');
  assert.equal(r.code, EXIT.ok, JSON.stringify(r.out));
  assert.equal(seen.filter((h) => h.url.endsWith('/commit')).length, 2);
});

test('requests: a registry change that meets 5xx is sent once and fails', async (t) => {
  const { seen, roost } = await fakeRoost(t, ({ method }) => (method === 'PUT' ? [503, {}] : [200, { projects: [] }]));
  const r = await roost('project', 'add', 'beta');
  assert.equal(r.code, EXIT.failure);
  assert.equal(seen.filter((h) => h.method === 'PUT').length, 1);
});

const doctorEnv = { CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 'secret', ROOST_NTFY_TOPIC: 'a-topic-for-tests' };
const doctorAnswers = (registryHeaders) => ({ method, url }) => {
  if (url === '/api/whoami') return [200, { identity: 'service', common_name: 'tests' }];
  if (url === '/_ds/lynx-reports/v1/tokens.css') return [200, {}];
  if (url === '/api/registry' && method === 'GET') return [200, { projects: [] }, registryHeaders];
  return [404, {}];
};

test('doctor: checks the registry by reading it and never writes it', async (t) => {
  const { seen, roost } = await fakeRoost(t, doctorAnswers({ etag: '"abc"' }), doctorEnv);
  const r = await roost('doctor');
  assert.equal(r.code, EXIT.ok, JSON.stringify(r.out));
  assert.deepEqual(r.out.checks.filter((c) => c.name.startsWith('registry')).map((c) => [c.name, c.ok]), [['registry readable', true]]);
  assert.deepEqual(seen.filter((h) => h.url === '/api/registry').map((h) => h.method), ['GET']);
});

test('doctor: a registry GET without an etag fails the check', async (t) => {
  const { roost } = await fakeRoost(t, doctorAnswers({}), doctorEnv);
  const r = await roost('doctor');
  assert.equal(r.code, EXIT.failure);
  assert.equal(r.out.checks.find((c) => c.name === 'registry readable').ok, false);
});
