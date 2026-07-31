# Runtime CI Health

A GitHub Pages dashboard, rebuilt hourly by a scheduled Action, showing pass/fail health for the
four scheduled `(Runtime)` GitHub Actions workflows in
[tenstorrent/tt-metal](https://github.com/tenstorrent/tt-metal) (branch `main`):

- `(Runtime) Performance Tests` — `.github/workflows/runtime-perf-tests.yaml`
- `(Runtime) Unit Tests` — `.github/workflows/runtime-unit-tests.yaml`
- `(Runtime) Integration Tests` — `.github/workflows/runtime-integration-tests.yaml`
- `(Runtime) Sanity Tests` — `.github/workflows/runtime-sanity-tests.yaml`

For each workflow it shows current pass/fail, a run-history strip across the
last ~15 days, who broke it and who fixed it for every regression, the last
passing run, pass rate, and mean time to green.

## How it works

The page has no backend, and — unlike the first version — it makes no GitHub
API calls from the visitor's browser. A scheduled GitHub Actions workflow
does the fetching instead:

```
.github/workflows/refresh.yml   hourly cron (:07) + workflow_dispatch + push to main
  └── scripts/generate.mjs      reads the 4 workflows, derives the model
        ├── public/index.html   this page, with the model inlined
        └── public/data.json    the same model, for machine readers
              → actions/deploy-pages
```

`generate.mjs` calls, once per workflow:

```
GET https://api.github.com/repos/tenstorrent/tt-metal/actions/workflows/<file>.yaml/runs?branch=main&per_page=100
```

It runs authenticated with the job's `GITHUB_TOKEN` (5000 requests/hour, for
the 4 requests it makes), so the 60/hour unauthenticated limit that used to be
shared by every visitor is gone entirely.

All pass/fail derivation — incident open/close transitions, pass rate, mean
time to green, last-passing-run — happens in `generate.mjs`. Its `slim()` and
`derive()` are a **verbatim lift** of the functions that previously ran in the
browser, moved rather than rewritten: there is exactly one copy of that logic
in the project, so the published numbers cannot drift from the ones the page
used to compute for itself. "Who broke/fixed it" is attributed to each run's
`head_commit.author` (the real commit author), not the triggering actor
(main-branch runs are almost always run by `github-merge-queue[bot]`).

Because the build inlines the model into `index.html`, the first paint needs
no network round trip at all — no loading state, no layout shift. The Refresh
button and a light 5-minute poll re-read `data.json` (a static file on the
same origin, not the GitHub API) so a tab left open across an hourly build
picks up the new numbers. The header reports when the data was built, and
warns if a build has been missed.

Opening `index.html` straight from the repo also works: its data island is
empty there, so it falls back to fetching `data.json` next to it.

## Deploying

GitHub Pages, built by the workflow above (Pages source = GitHub Actions,
not a branch):

<https://blozano-tt.github.io/runtime-ci-health/>

To rebuild by hand: **Actions → Refresh Runtime CI health dashboard → Run
workflow**. To run the generator locally:

```sh
GH_TOKEN=$(gh auth token) node scripts/generate.mjs   # writes ./public
```
