# Runtime CI Health

A single self-contained `index.html` that shows live pass/fail health for the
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

There is no backend and no build step. On load, the page calls the GitHub
Actions REST API directly from the browser (`api.github.com` sends CORS
headers on public-repo read endpoints, so this works with no proxy):

```
GET https://api.github.com/repos/tenstorrent/tt-metal/actions/workflows/<file>.yaml/runs?branch=main&per_page=100
```

All pass/fail derivation (incident open/close transitions, pass rate, mean
time to green, last-passing-run) happens client-side in JS from those
responses. "Who broke/fixed it" is attributed to each run's
`head_commit.author` (the real commit author), not the triggering actor
(main-branch runs are almost always run by `github-merge-queue[bot]`).

Unauthenticated requests to the GitHub API are rate-limited to 60/hour per IP.
The page caches its last successful fetch in `localStorage`, paints from
cache instantly on load, then refetches in the background — falling back to
the cache with an honest "stale, retrying" notice if the API is rate-limited
or unreachable. It auto-refreshes every 5 minutes while the tab is visible.

## Deploying

It's one HTML file — serve it from any static host. Currently published at
<https://users.local.tenstorrent.com/~blozano/tt-metal-runtime-ci/>.
