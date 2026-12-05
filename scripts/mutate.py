#!/usr/bin/env python3
import argparse
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path
from typing import NamedTuple, Optional

ROOT = Path(__file__).resolve().parent.parent
WORKER = 'npx vitest run'
UNIT = 'node --test test/unit/*.test.mjs'
LINKS = ('node_modules', 'web/node_modules')
TIMEOUT = 600
ANSI = re.compile(r'\x1b\[[0-9;]*m')
TIMING = re.compile(r'\s*\(?\d+(\.\d+)?ms\)?$')
LOCATION = re.compile(r'[\w/.-]+\.\w+:\d+')


class Mutant(NamedTuple):
    name: str
    file: str
    old: str
    new: str
    reason: Optional[str] = None


ORIGIN = 'if (!origin || origin !== new URL(req.url).origin)'
NEWEST = "const newest = entry.versions.at(-1);\n  const again = newest?.upload === input.upload && newest.state === 'pending' ? newest : undefined;"
REFRESH = "Object.assign(again, { change_note: input.change_note, findings: input.findings, allow_secrets: input.allow_secrets, source: input.source, pending_meta: meta });"
PUTRE = "/(\\d+)\\/([0-9a-f-]{36}|[0-9a-f]{64})\\/(.+)$/"
COMRE = "/(\\d+)\\/([0-9a-f-]{36}|[0-9a-f]{64})\\/commit$/"

MUTANTS = [Mutant(*t) for t in [
 ('origin-disabled','src/viewer.ts',ORIGIN,'if (false)'),
 ('origin-missing-ok','src/viewer.ts',ORIGIN,'if (origin && origin !== new URL(req.url).origin)'),
 ('origin-null-ok','src/viewer.ts',ORIGIN,"if (!origin || (origin !== 'null' && origin !== new URL(req.url).origin))"),
 ('origin-prefix','src/viewer.ts',ORIGIN,'if (!origin || !origin.startsWith(new URL(req.url).origin))'),
 ('origin-host-only','src/viewer.ts',ORIGIN,"if (!origin || origin === 'null' || new URL(origin).host !== new URL(req.url).host)"),
 ('origin-includes','src/viewer.ts',ORIGIN,"if (!origin || !origin.includes(new URL(req.url).host))"),
 ('origin-always-refuse','src/viewer.ts',ORIGIN,'if (true)'),
 ('nbf-deleted','src/auth.ts',"    if (typeof p.nbf === 'number' && p.nbf - LEEWAY_S > now) return null;\n",''),
 ('nbf-inverted','src/auth.ts',"p.nbf - LEEWAY_S > now","p.nbf + LEEWAY_S < now"),
 ('nbf-huge-leeway','src/auth.ts',"p.nbf - LEEWAY_S > now","p.nbf - 7200 > now"),
 ('aud-deleted','src/auth.ts',"    if (!aud.includes(env.POLICY_AUD)) return null;\n",''),
 ('iss-deleted','src/auth.ts',"    if (p.iss !== `https://${env.TEAM_DOMAIN}`) return null;\n",''),
 ('exp-deleted','src/auth.ts',"    if (typeof p.exp !== 'number' || p.exp + LEEWAY_S < now) return null;\n",''),
 ('begin-any-pending','src/model.ts',NEWEST,"const again = entry.versions.find((v) => v.upload === input.upload && v.state === 'pending');"),
 ('begin-any-key','src/model.ts',NEWEST,"const again = entry.versions.find((v) => v.upload === input.upload);"),
 ('begin-first','src/model.ts',"entry.versions.at(-1)","entry.versions[0]"),
 ('begin-pending-dropped','src/model.ts',"newest?.upload === input.upload && newest.state === 'pending' ? newest","newest?.upload === input.upload ? newest"),
 ('begin-not-live','src/model.ts',"newest.state === 'pending'","newest.state !== 'live'"),
 ('begin-key-ignored','src/model.ts',"newest?.upload === input.upload && newest.state === 'pending'","newest && newest.state === 'pending'"),
 ('begin-reuse-removed','src/model.ts',"? newest : undefined;","? undefined : undefined;"),
 ('begin-reuse-or','src/model.ts',"newest?.upload === input.upload && newest.state === 'pending' ? newest","newest?.upload === input.upload || newest?.state === 'pending' ? newest"),
 ('refresh-dropped','src/model.ts',"    "+REFRESH+"\n",''),
 ('refresh-change_note','src/model.ts',"{ change_note: input.change_note, findings: input.findings,","{ findings: input.findings,"),
 ('refresh-findings','src/model.ts',"findings: input.findings, allow_secrets: input.allow_secrets, source: input.source, pending_meta: meta });","allow_secrets: input.allow_secrets, source: input.source, pending_meta: meta });"),
 ('refresh-allow','src/model.ts',"allow_secrets: input.allow_secrets, source: input.source, pending_meta: meta });","source: input.source, pending_meta: meta });"),
 ('refresh-source','src/model.ts',"source: input.source, pending_meta: meta });","pending_meta: meta });"),
 ('refresh-meta','src/model.ts',"source: input.source, pending_meta: meta });","source: input.source });"),
 ('refresh-files-too','src/model.ts',REFRESH,REFRESH.replace("{ change_note","{ files: input.files, change_note")),
 ('refresh-updated','src/model.ts',"    m.updated = now;\n    return { doc: m, result: { n: again.n } };","    return { doc: m, result: { n: again.n } };", 'unclaimed: no test or doc says a retried begin moves Manifest.updated (set at src/model.ts:134, never read in src/ or cli/, only shown raw by /api/manifest and roost export); it also survives on base (the begin-time `m.updated = now` deleted at dc75471 src/model.ts:137)'),
 ('reuse-returns-new-n','src/model.ts',"return { doc: m, result: { n: again.n } };","return { doc: m, result: { n: again.n + 1 } };"),
 ('reportKind-identity','src/model.ts',"KINDS.find((k) => k === kind) ?? 'investigation'","kind as Kind"),
 ('reportKind-fallback','src/model.ts',"KINDS.find((k) => k === kind) ?? 'investigation'","KINDS.find((k) => k === kind) ?? 'explainer' as Kind"),
 ('triageCard-unnormalised','src/model.ts',"kind: reportKind(e.kind), stream: e.stream };","kind: e.kind, stream: e.stream };"),
 ('hub-kind-reverted','src/hub.ts',"proposed: { project: m.project, stream: proposed_stream?.id ?? stream, kind },","proposed: { project: m.project, stream: proposed_stream?.id ?? stream, kind: q?.pending_meta ? kind : r.kind },", 'equivalent: without a quarantined version newer than the live one, triageCard returns reportKind(e.kind) (src/model.ts:339), the same value as r.kind (src/hub.ts:25); with one, the mutant keeps kind (src/hub.ts:56)'),
 ('hub-kind-r','src/hub.ts',"proposed: { project: m.project, stream: proposed_stream?.id ?? stream, kind },","proposed: { project: m.project, stream: proposed_stream?.id ?? stream, kind: r.kind },"),
 ('hub-kind-e','src/hub.ts',"proposed: { project: m.project, stream: proposed_stream?.id ?? stream, kind },","proposed: { project: m.project, stream: proposed_stream?.id ?? stream, kind: e.kind },"),
 ('hub-reportView-raw','src/hub.ts',"kind: reportKind(e.kind),","kind: e.kind as any,"),
 ('api-malformed-accepted','src/api.ts',"if (typeof v !== 'string' || !SHA_RE.test(v)) throw","if (false) throw"),
 ('api-key-any-string','src/api.ts',"if (typeof v !== 'string' || !SHA_RE.test(v)) throw","if (typeof v !== 'string') throw"),
 ('api-key-typeof-dropped','src/api.ts',"if (typeof v !== 'string' || !SHA_RE.test(v)) throw","if (!SHA_RE.test(v as string)) throw"),
 ('api-null-as-absent','src/api.ts',"if (v === undefined) return crypto.randomUUID();","if (v == null) return crypto.randomUUID();"),
 ('api-no-key-fixed','src/api.ts',"if (v === undefined) return crypto.randomUUID();","if (v === undefined) return '00000000-0000-0000-0000-000000000000';"),
 ('api-client-key-ignored','src/api.ts',"upload: uploadKey(b.upload),","upload: (uploadKey(b.upload), crypto.randomUUID()),"),
 ('route-put-64hex-removed','src/index.ts',PUTRE,"/(\\d+)\\/([0-9a-f-]{36})\\/(.+)$/"),
 ('route-commit-64hex-removed','src/index.ts',COMRE,"/(\\d+)\\/([0-9a-f-]{36})\\/commit$/"),
 ('route-put-uuid-removed','src/index.ts',PUTRE,"/(\\d+)\\/([0-9a-f]{64})\\/(.+)$/"),
 ('route-commit-uuid-removed','src/index.ts',COMRE,"/(\\d+)\\/([0-9a-f]{64})\\/commit$/"),
 ('route-put-anykey','src/index.ts',PUTRE,"/(\\d+)\\/([^/]+)\\/(.+)$/", 'unclaimed: no claim covers a malformed key in the path: a [^/]+ route answers 404 unknown_upload (src/api.ts:137), or 403 wrong_identity to a browser, where the real route falls through to 404 not_found (src/index.ts:181); it also survives on base ([0-9a-f-]{36} widened to [^/]+ at dc75471 src/index.ts:146)'),
 ('route-commit-anykey','src/index.ts',COMRE,"/(\\d+)\\/([^/]+)\\/commit$/", 'unclaimed: no claim covers a malformed key in the path: a [^/]+ route answers 404 unknown_upload (src/api.ts:137), or 403 wrong_identity to a browser, where the real route falls through to 404 not_found (src/index.ts:181); it also survives on base ([0-9a-f-]{36} widened to [^/]+ at dc75471 src/index.ts:147)'),
 ('cli-5xx-retry-removed','cli/roost.mjs','if (res.status >= 500 && attempt < last)','if (false)'),
 ('cli-5xx-retry-every-method','cli/roost.mjs','if (res.status >= 500 && attempt < last)','if (res.status >= 500 && attempt < 2)'),
 ('cli-5xx-lt-to-le','cli/roost.mjs','if (res.status >= 500 && attempt < last)','if (res.status >= 500 && attempt <= last)'),
 ('cli-5xx-ge-501','cli/roost.mjs','if (res.status >= 500 && attempt < last)','if (res.status > 503 && attempt < last)'),
 ('cli-net-retry-removed','cli/roost.mjs','if (attempt >= last) throw','if (true) throw'),
 ('cli-net-retry-every-method','cli/roost.mjs','if (attempt >= last) throw','if (attempt >= 2) throw'),
 ('cli-last-1','cli/roost.mjs','const last = retry ? 2 : 0;','const last = retry ? 1 : 0;'),
 ('cli-last-3','cli/roost.mjs','const last = retry ? 2 : 0;','const last = retry ? 3 : 0;', 'unclaimed: no test counts the tries of a retried request (cli/roost.mjs:72), so a fourth try goes unseen; it also survives on base (both `attempt < 2` and `attempt >= 2` widened to 3 at dc75471 cli/roost.mjs:76,79)'),
 ('cli-last-nonretry-1','cli/roost.mjs','const last = retry ? 2 : 0;','const last = retry ? 2 : 1;'),
 ('cli-retry-default-all','cli/roost.mjs',"retry = method === 'GET' }","retry = true }"),
 ('cli-retry-default-none','cli/roost.mjs',"retry = method === 'GET' }","retry = false }"),
 ('cli-retry-default-notpost','cli/roost.mjs',"retry = method === 'GET' }","retry = method !== 'POST' }"),
 ('cli-begin-not-retried','cli/roost.mjs',"{ method: 'POST', body, retry: true }","{ method: 'POST', body }"),
 ('cli-no-upload-sent','cli/roost.mjs','  body.upload = uploadKey(id, body.files);\n',''),
 ('cli-upload-random','cli/roost.mjs','  body.upload = uploadKey(id, body.files);\n',"  body.upload = sha256(String(Math.random()));\n"),
 ('cli-uploadKey-unsorted','cli/roost.mjs','const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));','const sorted = [...files];'),
 ('cli-uploadKey-desc','cli/roost.mjs','(a.path < b.path ? -1 : a.path > b.path ? 1 : 0)','(a.path < b.path ? 1 : a.path > b.path ? -1 : 0)'),
 ('cli-uploadKey-no-id','cli/roost.mjs','return sha256(`${id}\\n${sorted','return sha256(`\\n${sorted'),
 ('cli-uploadKey-no-sha','cli/roost.mjs','`${f.path}\\t${f.sha256}\\n`','`${f.path}\\n`'),
 ('cli-uploadKey-no-path','cli/roost.mjs','`${f.path}\\t${f.sha256}\\n`','`${f.sha256}\\n`'),
 ('cli-put-not-retried','cli/roost.mjs',"headers: { 'content-type': typeOf(f.path) }, retry: true });","headers: { 'content-type': typeOf(f.path) } });"),
 ('cli-reindex-not-retried','cli/roost.mjs',"{ method: 'POST', retry: true }).catch","{ method: 'POST' }).catch"),
 ('cli-commit-req-retried','cli/roost.mjs',"commit`, { method: 'POST', body: {} })","commit`, { method: 'POST', body: {}, retry: true })"),
 ('cli-commit-loop-removed','cli/roost.mjs',"catch (e) { if (attempt >= 2) throw e; }","catch (e) { throw e; }"),
 ('cli-commit-loop-2tries','cli/roost.mjs',"catch (e) { if (attempt >= 2) throw e; }","catch (e) { if (attempt >= 1) throw e; }"),
 ('cli-registry-put-retried','cli/roost.mjs',"await req('/api/registry', { method: 'PUT', body: reg, headers: { 'if-match': etag ?? '\"\"' } });\n  ","await req('/api/registry', { method: 'PUT', body: reg, headers: { 'if-match': etag ?? '\"\"' }, retry: true });\n  "),
 ('api-undefined-branch-removed','src/api.ts',"  if (v === undefined) return crypto.randomUUID();\n",''),
 ('api-regex-no-end-anchor','src/api.ts',"if (typeof v !== 'string' || !SHA_RE.test(v)) throw","if (typeof v !== 'string' || !/^[0-9a-f]{64}/.test(v)) throw"),
 ('api-regex-no-start-anchor','src/api.ts',"if (typeof v !== 'string' || !SHA_RE.test(v)) throw","if (typeof v !== 'string' || !/[0-9a-f]{64}$/.test(v)) throw"),
 ('api-regex-case-insensitive','src/api.ts',"if (typeof v !== 'string' || !SHA_RE.test(v)) throw","if (typeof v !== 'string' || !/^[0-9a-f]{64}$/i.test(v)) throw"),
 ('api-key-status-422','src/api.ts',"throw new ApiError(400, 'bad_field', 'upload must","throw new ApiError(422, 'bad_field', 'upload must"),
 ('api-key-field-name','src/api.ts',"'upload must be 64 lowercase hex characters', 'upload')","'upload must be 64 lowercase hex characters', 'files')"),
 ('begin-newest-nonnull','src/model.ts',"newest?.upload === input.upload &&","newest!.upload === input.upload &&"),
 ('begin-newest-by-max-n','src/model.ts',"entry.versions.at(-1)","[...entry.versions].sort((a, b) => b.n - a.n)[0]", 'equivalent: entry.versions only grows by a push with n = highest n + 1 (src/model.ts:137-138), so its last element is the highest n, which at(-1) already picks (src/model.ts:130)'),
 ('refresh-wrong-target','src/model.ts',"Object.assign(again, {","Object.assign({}, {"),
 ('reportKind-inverted','src/model.ts',"KINDS.find((k) => k === kind)","KINDS.find((k) => k !== kind)"),
 ('triageCard-meta-kind-normalised','src/model.ts',"proposed_stream: meta.proposed_stream, kind: meta.kind, stream };","proposed_stream: meta.proposed_stream, kind: reportKind(meta.kind), stream };", 'unclaimed: no test gives a quarantined newer version a pending_meta.kind outside the eight (begin and triage validate it, src/api.ts:74, src/viewer.ts:79, so only pre-refile data has one), so src/model.ts:341 returning meta.kind raw is unpinned; it also survives on base (reportKind inlined at dc75471 src/model.ts:334)'),
 ('triageItem-kind-entry','src/model.ts',"title: e.title, summary: e.summary, kind,","title: e.title, summary: e.summary, kind: e.kind,"),
 ('triageItem-stream-entry','src/model.ts',"    stream, published: v.published ?? '',","    stream: e.stream, published: v.published ?? '',"),
 ('hub-stream-entry','src/hub.ts',"stream: proposed_stream?.id ?? stream, kind },","stream: proposed_stream?.id ?? e.stream, kind },"),
 ('cli-retry-default-get-or-put','cli/roost.mjs',"retry = method === 'GET' }","retry = method === 'GET' || method === 'PUT' }"),
 ('cli-key-ignores-content','cli/roost.mjs','  body.upload = uploadKey(id, body.files);\n',"  body.upload = uploadKey(id, body.files.map((f) => ({ ...f, sha256: '' })));\n"),
 ('cli-key-after-dryrun-random','cli/roost.mjs','  body.upload = uploadKey(id, body.files);\n',"  body.upload = uploadKey(id + Date.now(), body.files);\n"),
 ('nbf-typeof-inverted','src/auth.ts',"typeof p.nbf === 'number' && p.nbf - LEEWAY_S > now","typeof p.nbf !== 'number' || p.nbf - LEEWAY_S > now"),
 ('nbf-ge-boundary','src/auth.ts',"p.nbf - LEEWAY_S > now","p.nbf - LEEWAY_S >= now", 'unclaimed: no claim covers a token whose nbf is exactly LEEWAY_S ahead (src/auth.ts:73); it also survives on base (same line, dc75471 src/auth.ts:73)'),
 ('origin-case-insensitive','src/viewer.ts',ORIGIN,"if (!origin || origin.toLowerCase() !== new URL(req.url).origin)", 'unclaimed: no claim covers a mixed-case Origin header, which browsers never send (src/viewer.ts:14); it also survives on base (same line, dc75471 src/viewer.ts:14)'),
]]


def side(file):
    return UNIT if file.startswith('cli/') else WORKER


def bad_reason(reason):
    if reason is None:
        return None
    if reason.startswith('equivalent: ') and LOCATION.search(reason):
        return None
    if reason.startswith('unclaimed: ') and 'also survives on base' in reason:
        return None
    return 'reason is neither "equivalent: <why>, <file>:<line>" nor "unclaimed: <why>; also survives on base"'


def sh(cmd, cwd):
    p = subprocess.Popen(cmd, shell=True, cwd=cwd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         text=True, env={**os.environ, 'NO_COLOR': '1'}, start_new_session=True)
    try:
        out, _ = p.communicate(timeout=TIMEOUT)
    except subprocess.TimeoutExpired:
        os.killpg(p.pid, signal.SIGKILL)
        out, _ = p.communicate()
        return None, out
    except BaseException:
        os.killpg(p.pid, signal.SIGKILL)
        raise
    return p.returncode, out


def failing_tests(out):
    names = []
    for line in ANSI.sub('', out).splitlines():
        s = line.strip()
        if not s.startswith(('\u00d7', '\u2716')):
            continue
        name = TIMING.sub('', s[1:].strip())
        if name.startswith('failing tests') or name.endswith(('.mjs', '.ts')) or name in names:
            continue
        names.append(name)
    return names


def snapshot(dest):
    listed = subprocess.run(['git', 'ls-files', '-co', '--exclude-standard', '-z'], cwd=ROOT,
                            capture_output=True, check=True).stdout.decode().split('\0')
    for f in filter(None, listed):
        src = ROOT / f
        if f in LINKS or not os.path.lexists(src):
            continue
        (dest / f).parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dest / f, follow_symlinks=False)
    for link in LINKS:
        if (ROOT / link).exists():
            (dest / link).symlink_to(ROOT / link)


def tail(out, n=25):
    return '\n'.join(ANSI.sub('', out).splitlines()[-n:])


def prepare(work, sides):
    snapshot(work)
    rc, out = sh('npm run build:web', work)
    if rc != 0:
        print(f'build:web failed (exit {rc})\n{tail(out)}')
        return False
    for label, cmd in (('worker', WORKER), ('unit', UNIT)):
        if cmd not in sides:
            continue
        rc, out = sh(cmd, work)
        print(f'baseline {label}: {"ok" if rc == 0 else f"FAILED (exit {rc})"}', flush=True)
        if rc != 0:
            print(tail(out))
            return False
    return True


def run_mutant(m, work):
    path = work / m.file
    src = path.read_text(encoding='utf-8') if path.exists() else ''
    count = src.count(m.old)
    if count != 1:
        return 'ANCHOR', f'{count} occurrences of old in {m.file}'
    path.write_text(src.replace(m.old, m.new), encoding='utf-8')
    try:
        rc, out = sh(side(m.file), work)
    finally:
        path.write_text(src, encoding='utf-8')
    if rc is None:
        return 'INCONCLUSIVE', f'timed out after {TIMEOUT}s'
    if rc == 0:
        return ('EXPLAINED', m.reason) if m.reason else ('SURVIVED', 'no reason recorded')
    names = failing_tests(out)
    if not names:
        return 'INCONCLUSIVE', f'exit {rc} with no failing test name'
    if m.reason:
        return 'STALE', f'killed by "{names[0]}", delete its reason'
    return 'KILLED', names[0]


def edit(work, file, pattern, repl):
    path = work / file
    text, n = re.subn(pattern, repl, path.read_text(encoding='utf-8'), flags=re.M)
    assert n == 1, f'self-test sabotage matched {n} times in {file}: {pattern}'
    path.write_text(text, encoding='utf-8')


def break_baseline(work):
    (work / 'test/worker/selftest-fails.test.ts').write_text(
        "import { expect, test } from 'vitest';\ntest('selftest', () => expect(1).toBe(2));\n")


def explain_killed(work):
    edit(work, 'scripts/mutate.py', r"^( \('origin-disabled',.*)\),$",
         r"\1, 'equivalent: self-test, src/viewer.ts:14'),")


def break_anchor(work):
    edit(work, 'src/viewer.ts', r'!origin \|\| origin !==', '!origin  || origin !==')


def add_syntax_error(work):
    edit(work, 'scripts/mutate.py', r'^\]\]$', " ('selftest-syntax','src/viewer.ts',ORIGIN,'if ('),\n]]")


MUTANT_LINE = re.compile(r'^(KILLED|EXPLAINED|SURVIVED|STALE|ANCHOR|INCONCLUSIVE)\s+\S+ \(\d+s\)', re.M)
CONTROLS = [
    ('positive: untouched copy', None, ['origin-disabled'], 0, 'KILLED'),
    ('baseline: failing test added', break_baseline, ['origin-disabled'], 2, None),
    ('stale: killed mutant has a reason', explain_killed, ['origin-disabled'], 1, 'STALE'),
    ('anchor: old no longer occurs', break_anchor, ['origin-disabled'], 1, 'ANCHOR'),
    ('inconclusive: syntax-error mutant', add_syntax_error, ['selftest-syntax'], 1, 'INCONCLUSIVE'),
]


def self_test():
    t0 = time.time()
    failed = []
    for label, sabotage, only, want_rc, want_status in CONTROLS:
        copy = Path(tempfile.mkdtemp(prefix='roost-selftest-'))
        try:
            snapshot(copy)
            subprocess.run(['git', 'init', '-q'], cwd=copy, check=True)
            if sabotage:
                sabotage(copy)
            rc, out = sh(f'{sys.executable} scripts/mutate.py --only {" ".join(only)}', copy)
        finally:
            shutil.rmtree(copy, ignore_errors=True)
        seen = [m.group(1) for m in MUTANT_LINE.finditer(out)]
        ok = rc == want_rc and (seen == [want_status] if want_status else not seen)
        print(f'{"PASS" if ok else "FAIL"} {label} (want exit {want_rc}, {want_status or "no mutant line"};'
              f' got exit {rc}, {", ".join(seen) or "no mutant line"})', flush=True)
        if not ok:
            failed.append(label)
            print(tail(out))
    print(f'self-test: {len(CONTROLS) - len(failed)}/{len(CONTROLS)} controls behave in {time.time() - t0:.0f}s')
    return 1 if failed else 0


def main():
    ap = argparse.ArgumentParser(description='Mutation sweep: break the code in a copy, expect a test to fail.')
    ap.add_argument('--only', nargs='+', metavar='NAME', help='run only these mutants')
    ap.add_argument('--list', action='store_true', help='print mutant names and exit')
    ap.add_argument('--keep', action='store_true', help='keep the temp copy for debugging')
    ap.add_argument('--self-test', action='store_true', help='rerun the runner\'s own controls against sabotaged copies')
    args = ap.parse_args()
    if args.self_test:
        if args.only or args.list or args.keep:
            ap.error('--self-test takes no other option')
        return self_test()

    names = [m.name for m in MUTANTS]
    assert len(set(names)) == len(names), 'duplicate mutant name'
    if args.list:
        print('\n'.join(names))
        return 0
    unknown = [n for n in args.only or [] if n not in names]
    if unknown:
        print(f'unknown mutant: {", ".join(unknown)}', file=sys.stderr)
        return 2
    chosen = [m for m in MUTANTS if not args.only or m.name in args.only]

    malformed = [(m.name, bad_reason(m.reason)) for m in chosen]
    malformed = [(name, why) for name, why in malformed if why]
    for name, why in malformed:
        print(f'FORMAT       {name} | {why}')
    if malformed:
        return 1

    t0 = time.time()
    work = Path(tempfile.mkdtemp(prefix='roost-mutate-'))
    try:
        if not prepare(work, {side(m.file) for m in chosen}):
            print('baseline control failed: no mutant was run')
            return 2
        results = []
        for m in chosen:
            t = time.time()
            status, detail = run_mutant(m, work)
            results.append((m.name, status))
            print(f'{status:<12} {m.name} ({time.time() - t:.0f}s) | {detail}', flush=True)
    finally:
        if args.keep:
            print(f'kept {work}')
        else:
            shutil.rmtree(work, ignore_errors=True)

    tally = Counter(st for _, st in results)
    bad = [n for n, st in results if st not in ('KILLED', 'EXPLAINED')]
    print(f'killed {tally["KILLED"]} / explained survivors {tally["EXPLAINED"]} / failures {len(bad)}'
          f' in {time.time() - t0:.0f}s')
    if bad:
        print('failures: ' + ', '.join(bad))
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
