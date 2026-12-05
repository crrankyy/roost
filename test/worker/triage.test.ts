import { env } from 'cloudflare:test';
import { beforeAll, describe, expect, it } from 'vitest';
import { browser, call, publishPage, service, setupAccess } from './helpers';
// @ts-expect-error: a plain .mjs fixture, shared with the CLI tests
import { page } from '../fixtures/filing.mjs';

let svc = '', web = '';
const R2 = (env as any).REPORTS as R2Bucket;
const origin = { origin: 'https://roost.test' };
const j = (jwt: string, path: string, method = 'GET', body?: unknown, headers: Record<string, string> = {}) =>
  call(path, { jwt, method, body: body === undefined ? undefined : JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
const act = (ref: string, body: unknown) => j(web, `/api/triage/${ref}`, 'POST', body, origin);
const manifest = async (p: string) => (await (await R2.get(`p/${p}/manifest.json`))!.json()) as any;
const index = async () => (await (await R2.get('index/recent.json'))!.json()) as any;

const publish = async (project: string, id: string, extra: Record<string, unknown> = {}) =>
  (await publishPage(svc, project, id, { body: { kind: 'benchmark', title: id, ...extra }, content: `${id} AKIAIOSFODNN7EXAMPLE` })).body;

beforeAll(async () => {
  await setupAccess();
  svc = await service();
  web = await browser();
  const cur = await j(svc, '/api/registry');
  const p = (id: string) => ({ id, title: id.toUpperCase(), description: '', match: { remotes: [], paths: [], keywords: [] }, status: 'active' });
  await j(svc, '/api/registry', 'PUT', { projects: [p('tri'), p('dest')] }, { 'if-match': cur.headers.get('etag')! });
  await j(svc, '/api/stream/dest/landing', 'POST', { op: 'create' });
});

describe('triage', () => {
  it('confirm clears the item; undo brings it back', async () => {
    expect((await publish('tri', '2026-10-29-guess', { unattended: true })).triage).toBe(true);
    expect((await index()).triage.map((t: any) => t.id)).toContain('2026-10-29-guess');
    expect((await act('tri/2026-10-29-guess', { action: 'confirm' })).status).toBe(200);
    expect((await index()).triage.map((t: any) => t.id)).not.toContain('2026-10-29-guess');
    await act('tri/2026-10-29-guess', { action: 'undo' });
    expect((await index()).triage.map((t: any) => t.id)).toContain('2026-10-29-guess');
  });

  it('quarantine: confirm is refused; preview is sandboxed; publish anyway serves it', async () => {
    const findings = [{ file: 'index.html', line: 1, kind: 'aws-access-key', masked: '••••MPLE' }];
    await publish('tri', '2026-10-29-leak', { unattended: true, findings });
    expect((await act('tri/2026-10-29-leak', { action: 'confirm' })).status).toBe(422);
    const hub = await (await call('/api/hub', { jwt: web })).text();
    expect(hub).toContain('••••MPLE');
    expect(hub).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(JSON.parse(hub).reports.find((r: any) => r.id === 'tri/2026-10-29-leak')).toMatchObject({ state: 'quarantined', versions: [{ n: 1, file: '/triage/preview/tri/2026-10-29-leak/v1/' }] });
    const prev = await call('/triage/preview/tri/2026-10-29-leak/v1/', { jwt: web });
    expect(prev.headers.get('content-security-policy')).toBe('sandbox');
    expect((await call('/p/tri/r/2026-10-29-leak/v1/', { jwt: web })).status).toBe(404);
    await act('tri/2026-10-29-leak', { action: 'publish' });
    expect((await call('/p/tri/r/2026-10-29-leak/', { jwt: web })).status).toBe(200);
  });

  it('reject keeps the bytes, archives the report and never serves it', async () => {
    await publish('tri', '2026-10-29-bad', { unattended: true, findings: [{ file: 'index.html', line: 1, kind: 'k', masked: '••••abcd' }] });
    await act('tri/2026-10-29-bad', { action: 'reject' });
    const e = (await manifest('tri')).reports.find((r: any) => r.id === '2026-10-29-bad');
    expect(e.versions[0].state).toBe('rejected');
    expect(e.archived).toBeTruthy();
    expect(await R2.head('p/tri/r/2026-10-29-bad/v1/index.html')).not.toBeNull();
    expect((await call('/p/tri/r/2026-10-29-bad/v1/', { jwt: web })).status).toBe(404);
    expect((await index()).triage.map((t: any) => t.id)).not.toContain('2026-10-29-bad');
  });

  it('reclassify in place, with a new stream', async () => {
    await publish('tri', '2026-10-29-re', { unattended: true, new_stream: { id: 'proposed', title: 'Proposed' } });
    expect((await manifest('tri')).streams.map((s: any) => s.id)).not.toContain('proposed');
    const r = await (await act('tri/2026-10-29-re', { action: 'reclassify', kind: 'postmortem', new_stream: { id: 'proposed' } })).json<any>();
    expect(r.entry).toMatchObject({ kind: 'postmortem', stream: 'proposed', classification: { triage: false, confirmed: true, by: 'user' } });
    expect((await manifest('tri')).streams.map((s: any) => s.id)).toContain('proposed');
  });

  it('reclassify refuses the old kinds', async () => {
    expect((await act('tri/2026-10-29-re', { action: 'reclassify', kind: 'incident' })).status).toBe(422);
  });

  it('reclassify to another project: files stay, old URL redirects, new URL serves', async () => {
    await publish('tri', '2026-10-29-mover', { unattended: true });
    const r = await act('tri/2026-10-29-mover', { action: 'reclassify', project: 'dest', stream: 'landing' });
    expect(r.status).toBe(200);
    expect((await call('/p/tri/r/2026-10-29-mover/', { jwt: web })).headers.get('location')).toMatch(/\/p\/dest\/r\/2026-10-29-mover\/$/);
    expect(await (await call('/p/dest/r/2026-10-29-mover/', { jwt: web })).text()).toContain('2026-10-29-mover');
    expect((await manifest('dest')).reports[0]).toMatchObject({ home: 'tri', stream: 'landing' });
    const again = await publish('dest', '2026-10-29-mover', {});
    expect(again.version).toBe(2);
    expect(await R2.head('p/tri/r/2026-10-29-mover/v2/index.html')).not.toBeNull();
    expect((await j(svc, '/api/raw/dest/2026-10-29-mover/v1/index.html')).status).toBe(200);
  });
});

describe('a quarantined version never describes the live report', () => {
  const version = (id: string, title: string, lead: string, body: Record<string, unknown> = {}, stage = false) =>
    publishPage(svc, 'tri', id, {
      stage, body: { kind: 'benchmark', title, ...body },
      html: page({ kind: 'benchmark', project: 'tri', title, body: 'AKIAIOSFODNN7EXAMPLE' }).replace(/<p class="lead">[\s\S]*?<\/p>/, `<p class="lead">${lead}</p>`),
    });
  const leaky = { unattended: true, findings: [{ file: 'index.html', line: 1, kind: 'aws-access-key', masked: '••••MPLE' }], classification: { why: 'leaky run' } };
  const described = async (id: string) => {
    const e = (await manifest('tri')).reports.find((r: any) => r.id === id);
    return { title: e.title, summary: e.summary, latest: e.latest, states: e.versions.map((v: any) => v.state) };
  };
  const pendingMeta = async (id: string) => (await manifest('tri')).reports.find((r: any) => r.id === id).versions.filter((v: any) => v.pending_meta).map((v: any) => v.n);
  const listed = async (id: string) => (await index()).reports.find((r: any) => r.id === id);
  const record = async (id: string, n: number) => (await R2.get(`p/tri/r/${id}/v${n}/report.json`))!.json<any>();

  it('a quarantined v2 leaves v1 describing the report, and reject keeps it that way', async () => {
    const id = '2026-12-05-probe';
    await version(id, 'Good title', 'Good summary');
    await version(id, 'Leaky title', 'Leaky summary', leaky);
    expect(await described(id)).toEqual({ title: 'Good title', summary: 'Good summary', latest: 1, states: ['live', 'quarantined'] });
    expect(await listed(id)).toMatchObject({ title: 'Good title', summary: 'Good summary', version: 1 });
    expect(await record(id, 2)).toMatchObject({ version: 2, title: 'Leaky title', summary: 'Leaky summary', flags: { quarantined: true } });
    const hub = await (await call('/api/hub', { jwt: web })).json<any>();
    expect(hub.triage.find((t: any) => t.id === `tri/${id}`)).toMatchObject({ why: 'leaky run' });
    await act(`tri/${id}`, { action: 'reject' });
    expect(await described(id)).toEqual({ title: 'Good title', summary: 'Good summary', latest: 1, states: ['live', 'rejected'] });
    expect(await pendingMeta(id)).toEqual([]);
    expect(await listed(id)).toMatchObject({ title: 'Good title', version: 1 });
  });

  it('publish anyway makes the quarantined v2 describe the report', async () => {
    const id = '2026-12-05-probe-publish';
    await version(id, 'Good title', 'Good summary');
    await version(id, 'Leaky title', 'Leaky summary', leaky);
    await act(`tri/${id}`, { action: 'publish' });
    expect(await described(id)).toEqual({ title: 'Leaky title', summary: 'Leaky summary', latest: 2, states: ['live', 'live'] });
    expect(await pendingMeta(id)).toEqual([]);
    expect((await manifest('tri')).reports.find((r: any) => r.id === id).classification).toMatchObject({ triage: false, confirmed: true, by: 'user' });
    expect(await listed(id)).toMatchObject({ title: 'Leaky title', version: 2 });
  });

  it('an older version committed after a newer one does not describe the report', async () => {
    const id = '2026-12-05-late';
    const one = await version(id, 'First title', 'First summary', {}, true);
    const two = await version(id, 'Second title', 'Second summary', {}, true);
    expect((await j(svc, `${two.put_base}commit`, 'POST', {})).status).toBe(200);
    expect((await j(svc, `${one.put_base}commit`, 'POST', {})).status).toBe(200);
    expect(await described(id)).toEqual({ title: 'Second title', summary: 'Second summary', latest: 2, states: ['live', 'live'] });
    expect(await listed(id)).toMatchObject({ title: 'Second title', version: 2 });
    expect(await record(id, 1)).toMatchObject({ version: 1, title: 'First title', summary: 'First summary' });
  });
});
