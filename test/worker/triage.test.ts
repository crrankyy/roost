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
      stage, body: { kind: 'benchmark', title, summary: lead, ...body },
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

  const hubText = async () => JSON.stringify(await (await call('/api/hub', { jwt: web })).json<any>());

  it('a quarantined first publish shows none of its title or summary on the hub, before or after reject', async () => {
    const id = '2026-12-06-firstq';
    await version(id, 'Leaky first title', 'Leaky first summary', leaky);
    const before = JSON.parse(await hubText());
    expect(before.reports.find((r: any) => r.id === `tri/${id}`)).toMatchObject({ state: 'quarantined' });
    expect(before.triage.find((t: any) => t.id === `tri/${id}`)).toBeTruthy();
    expect(await hubText()).not.toMatch(/Leaky first/);
    await act(`tri/${id}`, { action: 'reject' });
    expect(await hubText()).not.toMatch(/Leaky first/);
  });

  it('publish anyway on a quarantined first publish makes it describe the report', async () => {
    const id = '2026-12-06-firstq-publish';
    await version(id, 'Leaky first title', 'Leaky first summary', leaky);
    await act(`tri/${id}`, { action: 'publish' });
    expect(await described(id)).toEqual({ title: 'Leaky first title', summary: 'Leaky first summary', latest: 1, states: ['live'] });
  });
});

describe('publish anyway applies what the triage card shows', () => {
  const leaky = { unattended: true, findings: [{ file: 'index.html', line: 1, kind: 'aws-access-key', masked: '••••MPLE' }] };
  const put = (id: string, body: Record<string, unknown>, stage = false) =>
    publishPage(svc, 'tri', id, { stage, body: { kind: 'investigation', title: id, ...body } });
  const entry = async (id: string) => (await manifest('tri')).reports.find((r: any) => r.id === id);
  const card = async (id: string) => {
    const t = (await (await call('/api/hub', { jwt: web })).json<any>()).triage.find((x: any) => x.id === `tri/${id}`);
    return { ...t.proposed, newStream: !!t.newStream };
  };
  const stream = (id: string, body: Record<string, unknown>) => j(svc, `/api/stream/tri/${id}`, 'POST', body);

  it('a version quarantined before pending_meta was kept still publishes', async () => {
    const id = '2026-12-05-legacy';
    await put(id, {});
    await put(id, { ...leaky, kind: 'benchmark' });
    const m = await manifest('tri');
    delete m.reports.find((r: any) => r.id === id).versions[1].pending_meta;
    await R2.put('p/tri/manifest.json', JSON.stringify(m));
    expect((await act(`tri/${id}`, { action: 'publish' })).status).toBe(200);
    const e = await entry(id);
    expect({ latest: e.latest, states: e.versions.map((v: any) => v.state) }).toEqual({ latest: 2, states: ['live', 'live'] });
  });

  const reclassified = async (id: string) => {
    await stream(`chosen-${id.slice(11)}`, { op: 'create' });
    await put(id, {});
    await put(id, { ...leaky, kind: 'benchmark', new_stream: { id: `discarded-${id.slice(11)}`, title: 'Discarded' } });
  };

  it('the card shows the filing publish would apply, before and after reclassify', async () => {
    const id = '2026-12-05-card';
    await reclassified(id);
    expect(await card(id)).toEqual({ project: 'tri', kind: 'benchmark', stream: 'discarded-card', newStream: true });
    await act(`tri/${id}`, { action: 'reclassify', kind: 'audit', stream: 'chosen-card' });
    expect(await card(id)).toEqual({ project: 'tri', kind: 'audit', stream: 'chosen-card', newStream: false });
  });

  it('reclassify then publish keeps the reclassified filing', async () => {
    const id = '2026-12-05-reclass';
    await reclassified(id);
    await act(`tri/${id}`, { action: 'reclassify', kind: 'audit', stream: 'chosen-reclass' });
    await act(`tri/${id}`, { action: 'publish' });
    const e = await entry(id);
    expect({ kind: e.kind, stream: e.stream, proposed: e.classification.proposed_stream }).toEqual({ kind: 'audit', stream: 'chosen-reclass', proposed: undefined });
    expect((await manifest('tri')).streams.map((s: any) => s.id)).not.toContain('discarded-reclass');
  });

  it('a stream renamed while a version is quarantined: the card and publish use the new id', async () => {
    const id = '2026-12-05-renamed';
    await stream('before', { op: 'create' });
    await put(id, { stream: 'before' });
    await put(id, { ...leaky, stream: 'before' });
    await stream('before', { op: 'rename', to: 'after' });
    expect((await card(id)).stream).toBe('after');
    await act(`tri/${id}`, { action: 'publish' });
    expect((await entry(id)).stream).toBe('after');
  });

  it('the card shows the quarantined version\'s stream, not the live one\'s', async () => {
    const id = '2026-12-05-held';
    await stream('live-held', { op: 'create' });
    await stream('held-held', { op: 'create' });
    await put(id, { stream: 'live-held' });
    await put(id, { ...leaky, kind: 'benchmark', stream: 'held-held' });
    expect(await card(id)).toEqual({ project: 'tri', kind: 'benchmark', stream: 'held-held', newStream: false });
  });

  it('a quarantined version older than the live one: the card shows what publish keeps', async () => {
    const id = '2026-12-05-older';
    await stream('a-older', { op: 'create' });
    await stream('b-older', { op: 'create' });
    await put(id, { stream: 'a-older' });
    await put(id, { ...leaky, kind: 'benchmark', stream: 'b-older' });
    await put(id, { kind: 'audit', stream: 'a-older' });
    expect(await card(id)).toEqual({ project: 'tri', kind: 'audit', stream: 'a-older', newStream: false });
    await act(`tri/${id}`, { action: 'publish' });
    const e = await entry(id);
    expect({ kind: e.kind, stream: e.stream, latest: e.latest }).toEqual({ kind: 'audit', stream: 'a-older', latest: 3 });
  });

  const listedItem = async (id: string) => {
    const t = (await index()).triage.find((x: any) => x.project === 'tri' && x.id === id);
    return { kind: t.kind, stream: t.stream };
  };

  it.each([
    ['newer than the live one', 'newer', ['investigation', 'a'], ['benchmark', 'b'], false, { kind: 'benchmark', stream: 'b-newer' }],
    ['older than the live one', 'older2', ['benchmark', 'a'], ['audit', 'b'], true, { kind: 'benchmark', stream: 'a-older2' }],
  ] as const)('a quarantined version %s: the index item shows what the hub card shows', async (_, name, live, held, liveLast, expected) => {
    const id = `2026-12-06-agree-${name}`;
    await stream(`a-${name}`, { op: 'create' });
    await stream(`b-${name}`, { op: 'create' });
    const filing = ([kind, s]: readonly [string, string]) => ({ kind, stream: `${s}-${name}` });
    await put(id, filing(live));
    await put(id, { ...leaky, ...filing(held) });
    if (liveLast) await put(id, filing(live));
    const { kind, stream: shown } = await card(id);
    expect({ kind, stream: shown }).toEqual(expected);
    expect(await listedItem(id)).toEqual(expected);
  });

  it('a kind outside the eight shows as an investigation on the card and in the index, while a version is quarantined', async () => {
    const id = '2026-12-06-oldkind';
    await put(id, {});
    await put(id, { ...leaky, kind: 'benchmark' });
    await put(id, {});
    const m = await manifest('tri');
    m.reports.find((r: any) => r.id === id).kind = 'explainer';
    await R2.put('p/tri/manifest.json', JSON.stringify(m));
    await stream('oldkind', { op: 'create' });
    expect((await card(id)).kind).toBe('investigation');
    expect(await listedItem(id)).toMatchObject({ kind: 'investigation' });
    const hub = await (await call('/api/hub', { jwt: web })).json<any>();
    expect(hub.reports.find((r: any) => r.id === `tri/${id}`).kind).toBe('investigation');
  });

  it('a new stream created by someone else before commit still files the report there', async () => {
    const id = '2026-12-05-raced';
    const staged = await put(id, { new_stream: { id: 'raced', title: 'Raced' } }, true);
    await stream('raced', { op: 'create' });
    expect((await j(svc, `${staged.put_base}commit`, 'POST', {})).status).toBe(200);
    expect((await entry(id)).stream).toBe('raced');
  });

  it('versions committed out of order, retried, then published: the newest describes the report', async () => {
    const id = '2026-12-05-mixed';
    const v: Awaited<ReturnType<typeof put>>[] = [];
    for (const [i, extra] of [{}, {}, leaky, leaky].entries()) v.push(await put(id, { title: `v${i + 1}`, ...extra }, true));
    const commit = (i: number) => j(svc, `${v[i].put_base}commit`, 'POST', {});
    for (const i of [0, 3, 2, 1, 2, 1]) expect((await commit(i)).status).toBe(200);
    let e = await entry(id);
    expect({ title: e.title, latest: e.latest, states: e.versions.map((x: any) => x.state) })
      .toEqual({ title: 'v2', latest: 2, states: ['live', 'live', 'quarantined', 'quarantined'] });
    expect((await index()).triage.filter((t: any) => t.id === id)).toHaveLength(1);
    await act(`tri/${id}`, { action: 'publish' });
    e = await entry(id);
    expect({ title: e.title, latest: e.latest }).toEqual({ title: 'v4', latest: 4 });
  });
});
