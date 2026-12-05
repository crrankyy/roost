import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { REPORT_ID_RE, type Manifest, type ReportEntry } from '../../src/model';
import { browser, call, service, setupAccess, sha } from './helpers';
// @ts-expect-error: a plain .mjs fixture, shared with the CLI tests
import { page } from '../fixtures/filing.mjs';

const R2 = (env as any).REPORTS as R2Bucket;
let svc = '', web = '';
const utcDate = () => new Date().toISOString().slice(0, 10);
const today = utcDate();

async function api(path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) {
  const res = await call(path, { jwt: svc, method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
  return { status: res.status, body: (await res.json()) as any, etag: res.headers.get('etag') };
}

const manifest = async () => (await (await R2.get('p/op/manifest.json'))!.json()) as Manifest;
const leak = { unattended: true, findings: [{ file: 'index.html', line: 1, kind: 'aws-access-key', masked: '••••MPLE' }] };

type SlugOrTitleDerivedId = { slug: string } | { id: string } | { slug: string; id: string };

async function begin(ref: SlugOrTitleDerivedId, title: string, extra: Record<string, unknown> = {}, content = '') {
  const html = page({ project: 'op', title, body: content });
  const files = [{ path: 'index.html', size: new TextEncoder().encode(html).length, sha256: await sha(html) }];
  const begun = await api('/api/publish', 'POST', { project: 'op', ...ref, kind: 'investigation', title, summary: 's', classification: { why: 'test', confirmed: true }, files, ...extra });
  return { html, begun };
}

async function publish(ref: SlugOrTitleDerivedId, title: string, extra: Record<string, unknown> = {}, content = '') {
  const { html, begun } = await begin(ref, title, extra, content);
  expect(begun.status, JSON.stringify(begun.body)).toBe(201);
  expect((await call(`${begun.body.put_base}index.html`, { jwt: svc, method: 'PUT', body: html })).status).toBe(200);
  const done = await api(`${begun.body.put_base}commit`, 'POST', {});
  expect(done.status, JSON.stringify(done.body)).toBe(200);
  return { begun: begun.body, done: done.body };
}

function titleDerived(id: string, created: string): ReportEntry {
  return {
    id, title: id, summary: '', kind: 'investigation', stream: null, tags: [], status: 'final', typed: {},
    archived: null, supersedes: null, superseded_by: null, created, latest: 1,
    classification: { by: 'claude', confirmed: true, triage: false, why: 'test' },
    versions: [{ n: 1, state: 'live', upload: 'u1', files: [], published: created, change_note: '', findings: [], allow_secrets: false, source: { unattended: false } }],
  };
}

beforeAll(async () => {
  await setupAccess();
  svc = await service();
  web = await browser();
  const cur = await api('/api/registry');
  await api('/api/registry', 'PUT', { projects: [{ id: 'op', title: 'OP', description: '', match: { remotes: [], paths: [], keywords: [] }, status: 'active' }] }, { 'if-match': cur.etag! });
  const m = await manifest();
  const opaque = { ...titleDerived('2026-12-01-k3x9q2m7vb', '2026-12-01T00:00:00Z'), slug_hash: await sha('elsewhere') };
  m.reports.push(titleDerived('2026-10-01-legacy-report', '2026-10-01T00:00:00Z'), titleDerived('2026-11-01-legacy-report', '2026-11-01T00:00:00Z'), opaque);
  await R2.put('p/op/manifest.json', JSON.stringify(m));
});

describe('report ids', () => {
  it.each([
    ['the CLI', { slug: 'leaky-quokka-ledger' }, 'Leaky Quokka Ledger'],
    ['a CLI from before opaque ids', { id: `${today}-leaky-wombat-ledger` }, 'Leaky Wombat Ledger'],
  ] as const)('%s: a quarantined first publish shows nothing of its title in its id, its url or the hub', async (_, ref, title) => {
    const words = /leaky|quokka|wombat|ledger/i;
    const { begun, done } = await publish(ref, title, leak, 'AKIAIOSFODNN7EXAMPLE');
    expect(done).toMatchObject({ state: 'quarantined', triage: true, id: begun.id });
    expect(begun.id).toMatch(REPORT_ID_RE);
    expect([begun.id, begun.put_base, done.url].join(' ')).not.toMatch(words);
    const hub = await (await call('/api/hub', { jwt: web })).text();
    expect(hub).not.toMatch(words);
    expect(JSON.parse(hub).reports.find((r: any) => r.id === `op/${begun.id}`)).toMatchObject({ state: 'quarantined', versions: [{ n: 1, file: `/triage/preview/op/${begun.id}/v1/` }] });
    const preview = await call(`/triage/preview/op/${begun.id}/v1/`, { jwt: web });
    expect(preview.status).toBe(200);
    expect(await preview.text()).toContain('AKIAIOSFODNN7EXAMPLE');
    expect(JSON.stringify(await manifest())).not.toContain('slug' in ref ? ref.slug : ref.id.slice(11));
  });

  it('a new report\'s id is the UTC date and ten random base32 characters', async () => {
    const before = utcDate();
    const { begun } = await publish({ slug: 'shaped' }, 'Shaped');
    const after = utcDate();
    expect(begun.id).toMatch(new RegExp(`^(${before}|${after})-[a-z2-7]{10}$`));
  });

  it('a slug wins over an id sent with it, and a slug of 60 characters is the longest taken', async () => {
    const one = await publish({ slug: 'both-a', id: `${today}-both-b` }, 'Both');
    expect((await publish({ slug: 'both-a' }, 'Both')).done).toMatchObject({ id: one.done.id, version: 2 });
    const longest = 'x'.repeat(60);
    expect((await begin({ slug: longest }, 'Long')).begun.status).toBe(201);
    expect((await begin({ slug: `${longest}x` }, 'Long')).begun.status).toBe(400);
    expect((await begin({ id: `${today}-${longest}x` }, 'Long')).begun.status).toBe(400);
  });

  it('a second publish with the same slug lands on the same report as v2', async () => {
    const one = await publish({ slug: 'twice' }, 'Twice', {}, 'CONTENT-ONE');
    const two = await publish({ slug: 'twice' }, 'Twice', {}, 'CONTENT-TWO');
    expect(two.done).toMatchObject({ id: one.done.id, version: 2, state: 'live' });
    expect((await manifest()).reports.find((r) => r.id === one.done.id)!.slug_hash).toBe(await sha('twice'));
    expect((await manifest()).reports.filter((r) => r.title === 'Twice').map((r) => [r.id, r.latest])).toEqual([[one.done.id, 2]]);
    expect(await (await call(`/p/op/r/${one.done.id}/`, { jwt: web })).text()).toContain('CONTENT-TWO');
  });

  it('a retried begin with the same slug and upload key gets the same id and version', async () => {
    const upload = 'a'.repeat(64);
    const first = (await begin({ slug: 'retried' }, 'Retried', { upload })).begun;
    const again = (await begin({ slug: 'retried' }, 'Retried', { upload, change_note: 'again' })).begun;
    expect(first.status).toBe(201);
    expect(again.body).toEqual(first.body);
    const e = (await manifest()).reports.find((r) => r.id === first.body.id)!;
    expect(e.versions.map((v) => [v.n, v.state, v.change_note])).toEqual([[1, 'pending', 'again']]);
  });

  it('a CLI from before opaque ids gets an opaque id for a new report, and its later publishes land on it', async () => {
    const { done } = await publish({ id: '2026-01-02-old-client' }, 'Old client');
    expect(done.id).not.toMatch(/old-client/);
    expect((await publish({ id: '2026-01-03-old-client' }, 'Old client')).done).toMatchObject({ id: done.id, version: 2 });
    expect((await publish({ slug: 'old-client' }, 'Old client')).done).toMatchObject({ id: done.id, version: 3 });
  });

  it('a report whose id came from its title before opaque ids takes republishes by that slug, the newest first', async () => {
    expect((await publish({ slug: 'legacy-report' }, 'Legacy report')).done).toMatchObject({ id: '2026-11-01-legacy-report', version: 2, state: 'live' });
    expect((await publish({ id: `${today}-legacy-report` }, 'Legacy report')).done).toMatchObject({ id: '2026-11-01-legacy-report', version: 3 });
    expect((await manifest()).reports.find((r) => r.id === '2026-10-01-legacy-report')!.versions).toHaveLength(1);
  });

  it('an opaque id is never read as a slug', async () => {
    expect((await publish({ slug: 'k3x9q2m7vb' }, 'Collide')).done).toMatchObject({ version: 1, id: expect.not.stringMatching(/^2026-12-01-k3x9q2m7vb$/) });
  });
});
