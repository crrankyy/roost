# Mutation sweep

`npm run mutate` checks that the tests would notice if the code broke. It makes small deliberate breaks in the code (mutants), such as turning an Origin check off or loosening a regex, and runs the tests against each one. A mutant is killed when a test fails. A mutant that survives is a claim the tests do not protect.

It needs Python 3 (standard library only) and the usual `npm install`.

## What it does

1. Copies the repo's tracked files and your uncommitted changes (`git ls-files -co --exclude-standard`) into a temp directory. Your working tree is never touched. `node_modules` and `web/node_modules` are symlinked, and `npm run build:web` runs in the copy.
2. Runs the baseline control: the worker suite (`npx vitest run`) and the unit suite (`node --test test/unit/*.test.mjs`) unmutated. If either fails, it exits 2 and runs no mutant, because a failing baseline makes every mutant look killed.
3. For each mutant, replaces `old` with `new` in the copy and runs the suite for that file's side (`cli/` runs the unit suite, everything else the worker suite). The file is restored afterwards.
4. Prints one line per mutant and a summary, then deletes the temp directory.

A mutant is killed only if the run exits non-zero and the output names at least one failing test. A non-zero exit with no failing test name (a crash at startup, a timeout) is `INCONCLUSIVE` and counts as a failure.

```sh
npm run mutate                              # every mutant
npm run mutate -- --list                    # print the names
npm run mutate -- --only origin-disabled cli-last-3
npm run mutate -- --keep                    # keep the temp copy and print its path
```

`npm run mutate -- --self-test` reruns the runner's own controls (a clean run, a failing baseline, a stale reason, a broken anchor, a syntax-error mutant) against sabotaged copies, prints PASS or FAIL for each and takes about 80 s (measured); run it after changing the runner.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Every mutant was killed, or survived with a reason, and none of the reasons is stale. |
| 1 | A failure: a survivor with no reason (`SURVIVED`), a killed mutant that still has a reason (`STALE`), an `old` that does not occur exactly once (`ANCHOR`), a run with no failing test name (`INCONCLUSIVE`), or a malformed reason (`FORMAT`). |
| 2 | No trustworthy run: the baseline failed, the build failed, or the arguments were wrong. No mutant was run. |

## How long it takes

About 13 minutes for the 95 mutants (775 s measured at 8bbae0b; 693 s on an earlier run with the machine otherwise idle), on a MacBook Pro (Intel Core i5-8259U, 8 logical cores, 16 GB, macOS 24.6.0) with Node 25.0.0 and Python 3.14.7. That is the temp copy, the web build and the baseline (about 1 minute together) plus 6 to 11 seconds per mutant, run one after another. `--only` is the way to iterate on one mutant (about 15 seconds).

## Adding a mutant

Add a tuple to `MUTANTS` in `scripts/mutate.py`:

```python
('origin-disabled', 'src/viewer.ts', ORIGIN, 'if (false)'),
```

The fields are `name` (unique), `file`, `old` (text that occurs exactly once in `file`) and `new`. Keep each mutant to one small, plausible bug. If the code the mutant targets changes, `old` stops matching and the run reports `ANCHOR <count>`: update the mutant, or delete it if the code is gone.

Run `npm run mutate -- --only <name>`. If it is killed, you are done. If it survives, either add a test that kills it, or record a reason as a fifth element.

## Survivor reasons

Some mutants cannot or should not be killed. Each one carries a `reason` in exactly one of two forms:

- `equivalent: <why the observable behaviour cannot differ, with file:line>`. The mutant changes the code but no caller can see the difference.
- `unclaimed: <why no claim covers it>; it also survives on base`. The behaviour is real, but no test, spec or PR description claims it, and the mutant also survives on the base commit, so this change did not lose a guarantee.

An example of each, from `scripts/mutate.py`:

```python
('hub-kind-reverted', 'src/hub.ts', ..., ...,
 'equivalent: without a quarantined version newer than the live one, triageCard returns reportKind(e.kind) (src/model.ts:339), the same value as r.kind (src/hub.ts:25); with one, the mutant keeps kind (src/hub.ts:56)'),
('nbf-ge-boundary', 'src/auth.ts', ..., ...,
 'unclaimed: no claim covers a token whose nbf is exactly LEEWAY_S ahead (src/auth.ts:73); it also survives on base (same line, dc75471 src/auth.ts:73)'),
```

Check an `unclaimed` mutant against the base commit by running the same mutation there (a scratch checkout with `scripts/mutate.py` copied in works). A mutant that only survives because the change removed a test is not unclaimed.

The runner checks the form: `equivalent:` must name a `file:line`, and `unclaimed:` must say `also survives on base`. A reason must be true. If a test later kills the mutant, the run fails with `STALE`: delete the reason. Do not add a reason to make a run pass; add the missing test instead.
