# ICM's tests

ICM's tests run under Node.js's built-in test runner with `tsx`. Each test file runs in its own process,
with a preload (`tests/xdg-isolate.mjs`) that gives the process its own temporary folder and its own
XDG config, data, state and cache folders, so a test run never reads or writes your real OpenCode or ICM
files.

Clone with full history (an ordinary `git clone`, not `--depth 1`): some tests read earlier versions of
ICM's own files with `git show`. `tests/history-pins.json` lists every commit they read, and
`tests/history-pins.test.ts` fails, naming the commit, when one is missing from your clone's history.
A test that reads a new commit from Git needs an entry there; the same test fails until it has one.

## Without acf-opencode: `npm run test:public`

```bash
npm ci --ignore-scripts --legacy-peer-deps
npm run test:public -- --test-concurrency=8
```

`--test-concurrency` sets how many test files run at once; Node's default is one fewer than your
processor count.

This runs every test file that needs no export of acf-opencode's sources: about two thirds of the suite,
and what pull requests run in CI, on Windows. In November 2026 the selection was 286 of the
452 test files, containing 4,952 tests, 11 of them skipped. On Linux it also passes except for two log-maintenance tests
that fail intermittently there (`cp079-log-maintenance.test.ts`, "final-unlink disappearance is benign
only on the already verified gzip path", and `host-v2-diagnostics-opt-in.test.ts`, T-G3); they are not
yet fixed. `scripts/test-public.mjs` chooses the files. It leaves a file out when the file, or anything
it imports through a relative path, mentions `.c0/`, and prints how many it chose. The rule is
deliberately conservative rather than exact: it would rather leave out a file that could have run. It
cannot see an import whose path is computed at run time; CI runs the selection in a fresh checkout
with no `.c0/`, so such a file fails there instead of passing unnoticed. `node scripts/test-public.mjs
--list` prints the selection without running it.

`tests/host-v2-external-manifest.test.ts` runs the packet's shipped verifier under Node in every run.
To run it under Bun executables as well, list them in `ICM_TEST_VERIFIER_BUNS`, separated as in `PATH`
(`;` on Windows, `:` elsewhere); unset, those runs are skipped.

## The full suite: `npm test` and `npm run typecheck`

The rest of the suite, and the type check, compile against a pinned export of acf-opencode's
context-API sources (the *C0 export*, in `.c0/`). Both scripts check that export first and stop with
instructions when it is missing or stale. To create it, clone
[acf-opencode](https://github.com/DefendTheDisabled/acf-opencode) (any clone that contains the commit
named in `c0-pin.json`) and run:

```bash
export ICM_HOST_REPO=/path/to/acf-opencode
export ICM_HOST_BUN=/path/to/bun-1.4.2/bun
npm run c0:export
npm run typecheck
npm test
```

(Or `npm run c0:export -- <commit> /path/to/acf-opencode`.) The export reads the clone with `git show` and
`git archive` and changes nothing in it. It checks every exported file against the hashes the pinned
commit records. `npm test` runs at Node's default concurrency: its script names the test files last, and
Node ignores test-runner options that come after them. For another setting, run Node directly:
`node --import tsx --import ./tests/xdg-isolate.mjs --test --test-concurrency=8 tests/*.test.ts`.

**Other checkouts and tools.** Some full-suite files, and maintainer instruments such as the A1 parity
check (`tests/instruments/icm3-a1-export.ts --check`), read acf-opencode's sources at commits they
pin, or start host code with the Bun that acf-opencode's build runs on. They take both from the
environment (`tests/local-checkouts.ts`), and fail naming the variable when it is unset:

| Variable | What it names |
|---|---|
| `ICM_HOST_REPO` | The acf-opencode clone, as for the C0 export. It must hold the acf-opencode commits these tests read, not only `c0-pin.json`'s. |
| `ICM_HOST_BUN` | A Bun executable, 1.4.2 or later. |

**Public and maintainer-only host commits.** `tests/host-pins.json` lists every acf-opencode commit the
tests, instruments and scripts name. The public ones are in acf-opencode's published history, so a clone
of acf-opencode holds them. Three come from acf-opencode's unpublished 1.x line and are maintainer-only:
`9d75c7495e` and `f92dc8607a`, which two tests read, and `d8c23abcb`, which comments only cite. A test that
reads a maintainer-only commit skips when your clone lacks it, with a message naming the commit; the
other tests in its file still run. `tests/host-pins.test.ts` proves that against a repository without
those commits.

**Maintainer instruments.** The scripts in `tests/instruments/` are run by hand, not by `npm test`. Those
that write run output take its folder from the environment: `ICM_TEST_RUN_ROOT` for the import dry-run
census, and `ICM_CONVERTER_TRIAL_VENUE` for the converter trial. The trial's `init` command creates that
folder, which must not exist yet, and marks it as the trial's; its other commands refuse a folder without
the mark, and its `clean` removes only the trial's own outputs.

**A known limit.** One full-suite file, `reset-integration.test.ts`, reads a design document the
maintainers keep outside this repository, and fails without it. `npm run test:public` includes none of
the files in this section.

## Comparisons with ICM's earlier line (the v1 oracles)

Some tests check that ICM 3.x behaves as ICM's earlier line for OpenCode 1.x (*v1*) did, by running that
line's own code. Each such test needs a separate checkout of this repository at a v1 commit, named by an
environment variable. When the variable is unset, those tests are **skipped** with a message naming it;
nothing is compared against a substitute.

| Variable | What it names |
|---|---|
| `ICM_V1_PHASE_ORACLE` | A checkout at `8881b757daf91247a065de2bf4f61535c7893c4b`, untouched. Before any test uses it, the tests check that the folder is the top of a Git checkout holding that commit and that its tracked `lib`, `package.json`, `package-lock.json` and `tests/ordinary-epoch-fixture.ts` match the commit; otherwise the test fails, naming the variable. |
| `ICM_V1_PRESENTER_ORACLE` | A v1 checkout carrying CP-ctx-083's applied-call presentation, for comparisons in `host-v2-applied-calls`, `host-v2-policy-population`, `host-v2-records` and `host-v2-tool-bridge`. |
| `ICM_V1_ORACLE_GIT_ROOT` | Optional: the repository the in-process v1 loader (`tests/instruments/icm3-pinned-v1.ts`) reads pinned files from. It defaults to this checkout. |

To make the phase oracle, from your clone of this repository:

```bash
git worktree add --detach ../icm-v1-oracle 8881b757daf91247a065de2bf4f61535c7893c4b
cd ../icm-v1-oracle
npm ci --ignore-scripts --legacy-peer-deps
npm run generate:prompts
```

then set `ICM_V1_PHASE_ORACLE` to that folder. That commit, like every commit the tests read from Git, is
in this repository's published history; `tests/history-pins.json` lists them. Where a test needs only a
v1 file's text, not v1 running, it reads the file from Git at its pinned commit and needs no oracle.

The presenter oracle needs a v1 commit carrying CP-ctx-083. That commit is not in the published line
yet, so for now the comparisons that need it skip. With no fixed commit to check it against, the tests
use the presenter oracle as you name it; only the phase oracle is checked.

Set `ICM_REQUIRE_V1_ORACLES=1` to make an unset oracle, or a missing maintainer-only acf-opencode commit
(above), a failure instead of a skip, so that a full maintainer run cannot pass by skipping these tests.
