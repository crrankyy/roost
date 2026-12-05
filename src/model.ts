// Storage schemas (PLAN 3.2) and the pure transforms the API applies to them inside casUpdate().
import { ApiError } from './store';

/** The report-builder skill's eight report types: Roost's only kinds. */
export const KINDS = ['investigation', 'architecture', 'audit', 'benchmark', 'decision', 'postmortem', 'status', 'changelog'] as const;
export type Kind = (typeof KINDS)[number];
/** The 13 kinds Roost used before 2026-11-17. Old filter URLs (/kind/<old>/) redirect through this; stored reports were refiled one by one. */
export const LEGACY_KIND_URL: Record<string, Kind> = {
  incident: 'postmortem', review: 'audit', plan: 'decision', analysis: 'investigation', experiment: 'benchmark',
  research: 'decision', explainer: 'architecture', runbook: 'architecture', summary: 'status',
};
/** The report-builder palettes a report or the hub can use. */
export const PALETTES = ['catppuccin', 'everforest', 'github', 'rosepine', 'dracula', 'nord'] as const;

/** What a report-builder report says about itself (its head and hero). Read from index.html at commit. */
export interface Filing { kind: string; project: string; stream: string; date: string; title: string; claim: string; lead: string; palette: string }

export interface Project {
  id: string; title: string; description: string;
  match: { remotes: string[]; paths: string[]; keywords: string[] };
  status: 'active' | 'archived';
}
export interface Registry { projects: Project[] }

export interface Stream {
  id: string; title: string; description: string;
  status: 'active' | 'done' | 'archived'; aliases: string[];
  started: string; last_report: string | null;
}

export interface Finding { file: string; line: number; kind: string; masked: string }

export interface VersionEntry {
  n: number;
  state: 'pending' | 'live' | 'quarantined' | 'rejected';
  upload: string;
  files: { path: string; size: number; sha256: string }[];
  published: string | null;
  change_note: string;
  findings: Finding[];
  allow_secrets: boolean;
  source: { branch?: string; commit?: string; session?: string; unattended: boolean };
  pending_meta?: PublishMeta; // what this version says about its report, kept while pending or quarantined
  format?: 'report-builder'; // absent: a legacy (lynx-reports era) page, served with the legacy chrome
}

export interface ReportEntry {
  id: string; title: string; summary: string; kind: Kind; stream: string | null; tags: string[];
  slug_hash?: string;
  claim?: string; palette?: string; date?: string; // from the report's own page (report-builder versions)
  status: 'draft' | 'final' | 'superseded';
  typed: Record<string, string | number | boolean>;
  archived: string | null;
  supersedes: string | null; superseded_by: string | null;
  created: string;
  latest: number | null; // latest live version
  home?: string;          // project whose R2 prefix holds the files, when reclassified from another project
  moved_to?: string;      // set on the old entry after a move; its URLs redirect there
  classification: {
    by: 'claude' | 'user'; confirmed: boolean; triage: boolean; why: string;
    proposed_stream?: { id: string; title: string };
  };
  versions: VersionEntry[];
}

export interface Manifest { project: string; updated: string; streams: Stream[]; reports: ReportEntry[] }

export const ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const REPORT_ID_RE = /^\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*$/;

export const manifestKey = (project: string) => `p/${project}/manifest.json`;
export const versionKey = (project: string, id: string, n: number, path: string) => `p/${project}/r/${id}/v${n}/${path}`;

export const DAY_MS = 86_400_000;
export const ACTIVE_DAYS = 14;
export const RECENT_LIMIT = 100;

// ---------- publish ----------

export interface PublishMeta {
  title: string; summary: string; kind: Kind; stream: string | null; tags: string[];
  claim?: string; palette?: string; date?: string;
  status: 'draft' | 'final'; typed: Record<string, string | number | boolean>;
  change_note: string; supersedes: string | null;
  classification: { why: string; triage: boolean; confirmed: boolean };
  proposed_stream?: { id: string; title: string };
  new_stream?: { id: string; title: string; description: string };
  stream_alias?: string; // the stream as the publish named it, when that was an alias of meta.stream
}

export interface BeginInput extends PublishMeta {
  slug: string; slug_hash: string; new_id: string; upload: string;
  files: VersionEntry['files']; findings: Finding[]; allow_secrets: boolean;
  source: VersionEntry['source'];
}

export const emptyManifest = (project: string, now: string): Manifest => ({ project, updated: now, streams: [], reports: [] });

export function findStream(m: Manifest, id: string): Stream | undefined {
  return m.streams.find((s) => s.id === id) ?? m.streams.find((s) => s.aliases.includes(id));
}

export const isQuarantine = (v: VersionEntry) => v.source.unattended && v.findings.length > 0 && !v.allow_secrets;

const titleDerivedReport = (m: Manifest, slug: string) =>
  m.reports.filter((r) => !r.slug_hash && r.id.slice(11) === slug).sort((a, b) => b.created.localeCompare(a.created))[0];

/** Claims the next version number for a report (creating the report entry if new). Idempotent per upload. */
export function begin(cur: Manifest | null, project: string, input: BeginInput, now: string) {
  const m = cur ?? emptyManifest(project, now);
  const meta: PublishMeta = { ...pickMeta(input) };
  if (meta.new_stream) {
    if (findStream(m, meta.new_stream.id)) throw new ApiError(409, 'stream_exists', `Stream ${meta.new_stream.id} exists`, 'new_stream');
    meta.stream = null;
  } else if (meta.stream) {
    const s = findStream(m, meta.stream);
    if (!s) throw new ApiError(422, 'unknown_stream', `No stream ${meta.stream} in ${project}`, 'stream');
    if (s.id !== meta.stream) meta.stream_alias = meta.stream;
    meta.stream = s.id;
  }
  if (meta.supersedes && !m.reports.some((r) => r.id === meta.supersedes)) {
    throw new ApiError(422, 'unknown_report', `No report ${meta.supersedes} to supersede`, 'supersedes');
  }
  let entry = m.reports.find((r) => r.slug_hash === input.slug_hash) ?? titleDerivedReport(m, input.slug);
  if (!entry) {
    entry = {
      id: input.new_id, slug_hash: input.slug_hash, title: input.new_id, summary: '', kind: meta.kind, stream: meta.stream, tags: [],
      status: meta.status, typed: {}, archived: null, supersedes: null, superseded_by: null, created: now, latest: null,
      classification: { by: 'claude', confirmed: false, triage: false, why: '' }, versions: [],
    };
    m.reports.push(entry);
  }
  if (entry.moved_to) throw new ApiError(409, 'moved', `This report moved to ${entry.moved_to}; publish there`, 'project');
  const newest = entry.versions.at(-1);
  const again = newest?.upload === input.upload && newest.state === 'pending' ? newest : undefined;
  if (again) {
    Object.assign(again, { change_note: input.change_note, findings: input.findings, allow_secrets: input.allow_secrets, source: input.source, pending_meta: meta });
    m.updated = now;
    return { doc: m, result: { id: entry.id, n: again.n } };
  }
  const n = Math.max(0, ...entry.versions.map((v) => v.n)) + 1;
  entry.versions.push({
    n, state: 'pending', upload: input.upload, files: input.files, published: null, change_note: input.change_note,
    findings: input.findings, allow_secrets: input.allow_secrets, source: input.source, pending_meta: meta,
  });
  m.updated = now;
  return { doc: m, result: { id: entry.id, n } };
}

function pickMeta(i: PublishMeta): PublishMeta {
  const { title, summary, kind, stream, tags, status, typed, change_note, supersedes, classification, proposed_stream, new_stream } = i;
  return { title, summary, kind, stream, tags, status, typed, change_note, supersedes, classification, proposed_stream, new_stream };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', mdash: '—', ndash: '–', middot: '·', hellip: '…' };
const text = (s: string) => s.replace(/<[^>]*>/g, '').replace(/&(#x[0-9a-f]+|#\d+|[a-z0-9]+);/gi, (m, e: string) =>
  e[0] === '#' ? String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENTITIES[e.toLowerCase()] ?? m).replace(/\s+/g, ' ').trim();

/**
 * Reads a report-builder report's filing from its HTML. The CLI has the same reader (cli/roost.mjs, readFiling);
 * test/fixtures/filing.html keeps the two in step. ponytail: regexes over the text, fine for the skill's own markup.
 */
export function readFiling(html: string): Filing | null {
  const meta = (n: string) => {
    const tag = html.match(new RegExp(`<meta\\b[^>]*\\bname\\s*=\\s*["']report:${n}["'][^>]*>`, 'i'))?.[0];
    return tag ? text(tag.match(/\bcontent\s*=\s*"([^"]*)"|\bcontent\s*=\s*'([^']*)'/i)?.slice(1).find((x) => x !== undefined) ?? '') : '';
  };
  if (!/<meta\b[^>]*\bname\s*=\s*["']report:kind["']/i.test(html)) return null;
  const first = (re: RegExp) => text(html.match(re)?.[1] ?? '');
  return {
    kind: meta('kind'), project: meta('project'), stream: meta('stream'), date: meta('date'),
    title: first(/<title[^>]*>([\s\S]*?)<\/title>/i), claim: first(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i),
    lead: first(/<p\b[^>]*\bclass\s*=\s*["'][^"']*\blead\b[^"']*["'][^>]*>([\s\S]*?)<\/p>/i),
    palette: html.match(/\/\* themes\/([a-z]+)\.css \*\//)?.[1] ?? 'catppuccin',
  };
}

/** Why a filing is not one Roost can take, or '' when it is fine. */
export function filingProblem(f: Filing | null): string {
  if (!f) return 'index.html has no report:kind meta tag; build it with the roost-report skill';
  if (!(KINDS as readonly string[]).includes(f.kind)) return `report:kind is "${f.kind}", not one of ${KINDS.join(', ')}`;
  if (!ID_RE.test(f.project)) return `report:project is "${f.project}", not a project id`;
  if (f.stream && !ID_RE.test(f.stream)) return `report:stream is "${f.stream}", not a stream id`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(f.date)) return `report:date is "${f.date}", not YYYY-MM-DD`;
  if (!f.title) return 'the page has no <title>';
  return '';
}

function versionFields(entry: ReportEntry, meta: PublishMeta) {
  return {
    title: meta.title, summary: meta.summary, kind: meta.kind, stream: meta.stream, tags: meta.tags,
    ...(meta.claim !== undefined ? { claim: meta.claim, palette: meta.palette, date: meta.date } : {}),
    status: entry.status === 'superseded' ? 'superseded' as const : meta.status, typed: meta.typed,
    supersedes: meta.supersedes ?? entry.supersedes,
    classification: {
      by: 'claude' as const, confirmed: meta.classification.confirmed, why: meta.classification.why, triage: meta.classification.triage,
      ...(meta.proposed_stream ? { proposed_stream: meta.proposed_stream } : {}),
    },
  };
}

function applyMetaIfNewest(m: Manifest, entry: ReportEntry, meta: PublishMeta, n: number, now: string) {
  if (n < (entry.latest ?? 0)) return;
  if (meta.new_stream) {
    if (!findStream(m, meta.new_stream.id)) m.streams.push({ ...meta.new_stream, status: 'active', aliases: [], started: now, last_report: null });
    meta.stream = meta.new_stream.id;
  }
  const stream = meta.stream ? findStream(m, meta.stream) : undefined;
  meta.stream = stream?.id ?? null;
  Object.assign(entry, versionFields(entry, meta));
  entry.latest = n;
  if (stream) stream.last_report = now;
  const target = meta.supersedes ? m.reports.find((r) => r.id === meta.supersedes) : undefined;
  if (target && target.id !== entry.id) { target.status = 'superseded'; target.superseded_by = entry.id; }
}

/** Makes a pending version live, applying its metadata, or quarantined, holding it back for triage. Idempotent. */
export function commit(cur: Manifest | null, id: string, n: number, upload: string, now: string, filing?: Filing) {
  const m = cur;
  const entry = m?.reports.find((r) => r.id === id);
  const v = entry?.versions.find((x) => x.n === n);
  if (!m || !entry || !v || v.upload !== upload) throw new ApiError(404, 'unknown_upload');
  if (v.state !== 'pending') return { doc: m, result: { state: v.state, entry, meta: v.pending_meta } };
  const meta = v.pending_meta!;
  if (filing) { // the page's own words win: it is the one place a report is described
    Object.assign(meta, { title: filing.title, summary: filing.lead.slice(0, 500), claim: filing.claim, palette: filing.palette, date: filing.date });
    v.format = 'report-builder';
  }
  v.state = isQuarantine(v) ? 'quarantined' : 'live';
  v.published = now;
  if (v.state === 'live') {
    delete v.pending_meta;
    applyMetaIfNewest(m, entry, meta, n, now);
  } else {
    entry.classification.triage = true;
  }
  m.updated = now;
  return { doc: m, result: { state: v.state, entry, meta } };
}

/** The report.json written once per version at commit (SPEC 3.4): that version's own metadata, when known. */
export function reportJson(project: string, e: ReportEntry, v: VersionEntry, meta?: PublishMeta) {
  const d = meta ? versionFields(e, meta) : e;
  return {
    id: e.id, version: v.n, project, kind: d.kind, stream: d.stream, title: d.title, summary: d.summary,
    tags: d.tags, status: d.status, typed: d.typed, created: e.created, published: v.published,
    change_note: v.change_note, classification: d.classification,
    flags: { quarantined: v.state === 'quarantined', secret_findings: v.findings.length },
    source: v.source, supersedes: d.supersedes, archived: !!e.archived,
  };
}

// ---------- streams ----------

export type StreamOp =
  | { op: 'create'; title: string; description: string }
  | { op: 'rename'; to: string; title?: string }
  | { op: 'merge'; to: string }
  | { op: 'done' | 'archive' | 'unarchive' };

export function streamOp(cur: Manifest | null, project: string, id: string, o: StreamOp, now: string) {
  const m = cur ?? emptyManifest(project, now);
  const s = findStream(m, id);
  if (o.op === 'create') {
    if (s) throw new ApiError(409, 'stream_exists');
    const created: Stream = { id, title: o.title, description: o.description, status: 'active', aliases: [], started: now, last_report: null };
    m.streams.push(created);
    m.updated = now;
    return { doc: m, result: created };
  }
  if (!s) throw new ApiError(404, 'unknown_stream');
  if (o.op === 'rename') {
    if (o.to !== s.id && findStream(m, o.to)) throw new ApiError(409, 'stream_exists');
    if (o.to !== s.id) {
      s.aliases = [...new Set([...s.aliases, s.id])];
      for (const r of m.reports) if (r.stream === s.id) r.stream = o.to;
      s.id = o.to;
    }
    if (o.title) s.title = o.title;
  } else if (o.op === 'merge') {
    const t = findStream(m, o.to);
    if (!t || t === s) throw new ApiError(422, 'bad_merge_target');
    t.aliases = [...new Set([...t.aliases, s.id, ...s.aliases])];
    for (const r of m.reports) if (r.stream === s.id) r.stream = t.id;
    if ((s.last_report ?? '') > (t.last_report ?? '')) t.last_report = s.last_report;
    m.streams = m.streams.filter((x) => x !== s); // metadata only: its id lives on as an alias
    m.updated = now;
    return { doc: m, result: t };
  } else {
    s.status = o.op === 'unarchive' ? 'active' : o.op === 'done' ? 'done' : 'archived';
  }
  m.updated = now;
  return { doc: m, result: s };
}

// ---------- global index ----------

export interface RecentItem {
  project: string; project_title: string; id: string; title: string; summary: string; kind: Kind;
  stream: string | null; status: ReportEntry['status']; published: string; version: number; versions: number;
}
export interface TriageItem extends Omit<RecentItem, 'status' | 'versions'> {
  quarantined: boolean; findings: Finding[]; why: string; unattended: boolean; versions: number;
  proposed_stream?: { id: string; title: string };
}
export interface ProjectSummary { id: string; title: string; reports: number; active_streams: number; last: string | null }
export interface StreamSummary {
  project: string; project_title: string; id: string; title: string; reports: number; last_report: string; spark: number[];
}
export interface RecentIndex {
  updated: string; reports: RecentItem[]; triage: TriageItem[]; projects: ProjectSummary[]; streams: StreamSummary[];
}

export const streamHidden = (m: Manifest, e: ReportEntry) =>
  !!e.stream && m.streams.find((s) => s.id === e.stream)?.status === 'archived';
export const visible = (m: Manifest, e: ReportEntry) => e.latest !== null && !e.archived && !e.moved_to && !streamHidden(m, e);
/** Where a report's files live in R2 (its original project, if it was moved). */
export const filesProject = (m: Manifest, e: ReportEntry) => e.home ?? m.project;

export function liveVersion(e: ReportEntry): VersionEntry | undefined {
  return e.versions.find((v) => v.n === e.latest);
}

export function triageItem(m: Manifest, e: ReportEntry, projectTitle: string): TriageItem | null {
  if (e.archived || e.moved_to) return null;
  const q = [...e.versions].reverse().find((v) => v.state === 'quarantined');
  if (!q && !e.classification.triage) return null;
  const v = q ?? liveVersion(e);
  if (!v) return null;
  const { why, proposed_stream, kind, stream } = triageCard(m, e, q);
  return {
    project: m.project, project_title: projectTitle, id: e.id, title: e.title, summary: e.summary, kind,
    stream, published: v.published ?? '', version: v.n, quarantined: !!q, findings: q?.findings ?? [],
    why, unattended: v.source.unattended, versions: e.versions.length,
    ...(proposed_stream ? { proposed_stream } : {}),
  };
}

export const reportKind = (kind: string): Kind => KINDS.find((k) => k === kind) ?? 'investigation';

export function triageCard(m: Manifest, e: ReportEntry, q: VersionEntry | undefined) {
  const meta = q && q.n > (e.latest ?? 0) ? q.pending_meta : undefined;
  if (!meta) return { why: e.classification.why, proposed_stream: e.classification.proposed_stream, kind: reportKind(e.kind), stream: e.stream };
  const stream = meta.stream ? findStream(m, meta.stream)?.id ?? null : null;
  return { why: meta.classification.why, proposed_stream: meta.proposed_stream, kind: meta.kind, stream };
}

/** Everything one project contributes to the index, derived from its manifest alone. */
export function projectSlice(m: Manifest, p: Project, now: string) {
  if (p.status === 'archived') return { reports: [], triage: [], project: null, streams: [] };
  const live = m.reports.filter((e) => visible(m, e));
  const reports: RecentItem[] = live.map((e) => ({
    project: m.project, project_title: p.title, id: e.id, title: e.title, summary: e.summary, kind: e.kind,
    stream: e.stream, status: e.status, published: liveVersion(e)!.published ?? '', version: e.latest!,
    versions: e.versions.filter((v) => v.state === 'live').length,
  }));
  const triage = m.reports.map((e) => triageItem(m, e, p.title)).filter((t): t is TriageItem => !!t);
  const cutoff = Date.parse(now) - ACTIVE_DAYS * DAY_MS;
  const streams: StreamSummary[] = m.streams
    .filter((s) => s.status === 'active' && s.last_report && Date.parse(s.last_report) >= cutoff)
    .map((s) => {
      const mine = live.filter((e) => e.stream === s.id);
      const spark = Array(10).fill(0);
      for (const e of mine) for (const v of e.versions) {
        if (v.state !== 'live' || !v.published) continue;
        const b = Math.floor(((Date.parse(v.published) - cutoff) / (ACTIVE_DAYS * DAY_MS)) * 10);
        if (b >= 0 && b < 10) spark[b]++;
      }
      return { project: m.project, project_title: p.title, id: s.id, title: s.title, reports: mine.length, last_report: s.last_report!, spark };
    });
  const last = reports.reduce<string | null>((a, r) => (!a || r.published > a ? r.published : a), null);
  return { reports, triage, project: { id: p.id, title: p.title, reports: reports.length, active_streams: streams.length, last }, streams };
}

/** Replaces one project's slice in the index. Recomputing (not patching) lets any later write heal a missed one. */
export function mergeSlice(cur: RecentIndex | null, projectId: string, slice: ReturnType<typeof projectSlice>, now: string): RecentIndex {
  const i = cur ?? { updated: now, reports: [], triage: [], projects: [], streams: [] };
  const other = <T extends { project: string }>(xs: T[]) => xs.filter((x) => x.project !== projectId);
  const byDate = (a: { published: string }, b: { published: string }) => b.published.localeCompare(a.published);
  return {
    updated: now,
    reports: [...other(i.reports), ...slice.reports].sort(byDate).slice(0, RECENT_LIMIT),
    triage: [...other(i.triage), ...slice.triage].sort(byDate),
    projects: [...i.projects.filter((p) => p.id !== projectId), ...(slice.project ? [slice.project] : [])]
      .sort((a, b) => (b.last ?? '').localeCompare(a.last ?? '')),
    streams: [...other(i.streams), ...slice.streams].sort((a, b) => b.last_report.localeCompare(a.last_report)),
  };
}

// ---------- triage (SPEC 5.4, 5.5) ----------

export type TriageAction =
  | { action: 'confirm' } | { action: 'undo' } | { action: 'publish' } | { action: 'reject' }
  | { action: 'reclassify'; kind?: Kind; stream?: string | null; new_stream?: { id: string; title: string } };

/** Applies a triage action to one report within its own project. Cross-project moves are handled by the caller. */
export function triage(cur: Manifest | null, id: string, a: TriageAction, now: string) {
  const m = cur;
  const e = m?.reports.find((r) => r.id === id);
  if (!m || !e || e.moved_to) throw new ApiError(404, 'unknown_report');
  const q = e.versions.filter((v) => v.state === 'quarantined');
  const c = e.classification;
  switch (a.action) {
    case 'confirm':
      if (q.length) throw new ApiError(422, 'review_required', 'A quarantined report must be reviewed: publish it anyway or reject it');
      Object.assign(c, { triage: false, confirmed: true, by: 'user' });
      break;
    case 'undo':
      Object.assign(c, { triage: true, confirmed: false, by: 'claude' });
      break;
    case 'publish':
      if (!q.length) throw new ApiError(409, 'not_quarantined');
      for (const v of q) {
        v.state = 'live';
        v.allow_secrets = true;
        if (v.pending_meta) applyMetaIfNewest(m, e, v.pending_meta, v.n, now);
        else e.latest = Math.max(e.latest ?? 0, v.n);
        delete v.pending_meta;
      }
      Object.assign(e.classification, { triage: false, confirmed: true, by: 'user' });
      break;
    case 'reject':
      if (!q.length) throw new ApiError(409, 'not_quarantined');
      for (const v of q) { v.state = 'rejected'; delete v.pending_meta; }
      if (e.latest === null) e.archived = e.archived ?? now; // nothing else to show: keep it, archived
      c.triage = false;
      break;
    case 'reclassify': {
      if (a.kind) e.kind = a.kind;
      if (a.new_stream) {
        if (findStream(m, a.new_stream.id)) throw new ApiError(409, 'stream_exists');
        m.streams.push({ id: a.new_stream.id, title: a.new_stream.title, description: '', status: 'active', aliases: [], started: now, last_report: null });
        e.stream = a.new_stream.id;
      } else if (a.stream !== undefined) {
        const s = a.stream === null ? undefined : findStream(m, a.stream);
        if (a.stream !== null && !s) throw new ApiError(422, 'unknown_stream');
        e.stream = s?.id ?? null;
      }
      if (e.stream) {
        const s = m.streams.find((x) => x.id === e.stream)!;
        const pub = e.versions.filter((v) => v.published).map((v) => v.published!).sort().at(-1) ?? now;
        if (!s.last_report || pub > s.last_report) s.last_report = pub;
      }
      delete c.proposed_stream;
      for (const meta of q.map((v) => v.pending_meta)) {
        if (!meta) continue;
        if (a.kind) meta.kind = a.kind;
        if (a.new_stream || a.stream !== undefined) meta.stream = e.stream;
        delete meta.new_stream;
        delete meta.proposed_stream;
      }
      Object.assign(c, { triage: q.length > 0, confirmed: !q.length, by: 'user' });
      break;
    }
  }
  m.updated = now;
  return { doc: m, result: e };
}
