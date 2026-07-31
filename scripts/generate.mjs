#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────────────
   Build-time data generator for the Runtime CI Health dashboard.

   This runs inside the scheduled GitHub Action, NOT in the visitor's
   browser. It reads the four (Runtime) workflows from the GitHub Actions
   REST API, derives the whole model — incidents, pass rate, MTTR — and
   writes:

       public/data.json    the derived model + generated_at
       public/index.html   the page, with that model inlined so first
                           paint needs no network round trip at all

   `slim()` and `derive()` below are a VERBATIM lift of the functions that
   used to run client-side in index.html. They are deliberately not
   rewritten, refactored or re-expressed: the dashboard's incident
   semantics were already verified in that form, and re-implementing them
   in another language (or another style) is exactly how a subtle
   attribution mismatch gets introduced. There is now exactly one copy of
   this logic in the project, and it lives here.
   ───────────────────────────────────────────────────────────────────── */

import { writeFile, mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = process.env.OUT_DIR || "public";

/* ═══ configuration ══════════════════════════════════════════════════
   Kept byte-identical to the values the client used, so the generated
   model is the same model the page used to compute for itself. */
var REPO = "tenstorrent/tt-metal";
var BRANCH = "main";
var WORKFLOWS = [
  { name: "(Runtime) Performance Tests", file: "runtime-perf-tests.yaml" },
  { name: "(Runtime) Unit Tests",        file: "runtime-unit-tests.yaml" },
  { name: "(Runtime) Integration Tests", file: "runtime-integration-tests.yaml" },
  { name: "(Runtime) Sanity Tests",      file: "runtime-sanity-tests.yaml" }
];
var PER_PAGE    = 100;               /* max the API allows in one request */
var WINDOW_DAYS = 15;                /* display + stats window, shared by all suites */

/* A run is decisive only if it says something about main's health.
   cancelled / skipped runs are excluded entirely — counting them as
   failures would invent regressions that never happened. */
var SKIP_SET = { cancelled: 1, skipped: 1, neutral: 1, stale: 1 };

var DAY = 864e5;
function D(s) { return new Date(s); }

/* ═══ 1. fetch ═══════════════════════════════════════════════════════ */

/* Slim each run down to what the page renders, so data.json is a few
   tens of KB rather than megabytes of API payload. */
function slim(r) {
  var hc = r.head_commit || {};
  var author = (hc.author && hc.author.name) || null;
  var msg = (hc.message || "").split("\n")[0].trim();
  return {
    id: r.id, n: r.run_number, c: r.conclusion, t: r.created_at,
    short: String(r.head_sha || "").slice(0, 7),
    author_name: author, event: r.event,
    msg: msg.length > 118 ? msg.slice(0, 117) + "…" : msg
  };
}

const TOKEN = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || "";

async function fetchWorkflow(wf) {
  var url = "https://api.github.com/repos/" + REPO + "/actions/workflows/" +
            encodeURIComponent(wf.file) + "/runs?branch=" + encodeURIComponent(BRANCH) +
            "&per_page=" + PER_PAGE;
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "runtime-ci-health-generator"
  };
  /* authenticated at build time: 5000 req/hr instead of 60, for 4 requests */
  if (TOKEN) headers.Authorization = "Bearer " + TOKEN;

  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, { headers });
      if (res.status === 403 || res.status === 429 || res.status >= 500) {
        throw new Error("GitHub API " + res.status + " " + (await res.text()).slice(0, 200));
      }
      if (!res.ok) throw new Error("GitHub API " + res.status);
      const j = await res.json();
      return (j.workflow_runs || []).map(slim);
    } catch (e) {
      lastErr = e;
      if (attempt === 4) break;
      const wait = 2000 * attempt;
      console.warn("  retry " + attempt + " for " + wf.file + " after " + wait + "ms: " + e.message);
      await new Promise(r => setTimeout(r, wait));
    }
  }
  throw new Error("failed to fetch " + wf.file + ": " + lastErr.message);
}

async function fetchAll() {
  const byFile = {};
  /* sequential: 4 requests, no reason to hammer, keeps logs readable */
  for (const wf of WORKFLOWS) {
    const runs = await fetchWorkflow(wf);
    console.log("  " + wf.file + ": " + runs.length + " runs");
    byFile[wf.file] = runs;
  }
  return byFile;
}

/* ═══ 2. derive ══════════════════════════════════════════════════════
   Same incident semantics as before: a pass→fail transition opens an
   incident, the next passing run closes it, and an incident still open at
   the end of history is "not fixed yet". Incidents are detected over the
   FULL fetched history (up to 100 runs per suite) so a breaker older than
   the display window can still be named; only incidents overlapping the
   window are shown. */
function derive(byFile, nowMs) {
  var t1 = nowMs, t0 = nowMs - WINDOW_DAYS * DAY;
  var runUrl = "https://github.com/" + REPO + "/actions/runs/";
  var shaUrl = "https://github.com/" + REPO + "/commit/";

  var out = [], totRuns = 0, totPass = 0, green = 0, openInc = 0, allMttr = [], incCount = 0;

  WORKFLOWS.forEach(function (wf) {
    var all = (byFile[wf.file] || [])
      .filter(function (r) { return r.c && !SKIP_SET[r.c]; })
      .map(function (r) {
        var o = {};
        for (var k in r) o[k] = r[k];
        o.pass = r.c === "success";
        o.url = runUrl + r.id;
        o.commit_url = shaUrl + r.short;
        return o;
      })
      .sort(function (a, b) { return D(a.t) - D(b.t); });

    var base = {
      name: wf.name,
      short_name: wf.name.replace("(Runtime) ", ""),
      slug: wf.file.replace(/\.ya?ml$/, ""),
      path: ".github/workflows/" + wf.file,
      workflow_url: "https://github.com/" + REPO + "/blob/" + BRANCH +
                    "/.github/workflows/" + wf.file
    };

    if (!all.length) {
      base.empty = true; base.runs = []; base.incidents = []; base.stats = {};
      out.push(base); return;
    }

    /* incidents across the whole fetched history */
    var incidents = [], cur = null;
    all.forEach(function (r) {
      if (!r.pass) {
        if (!cur) cur = { breaker: r, first: r, fails: 1 };
        else cur.fails++;
      } else if (cur) {
        cur.fixer = r; incidents.push(cur); cur = null;
      }
    });
    if (cur) { cur.fixer = null; incidents.push(cur); }

    var win = all.filter(function (r) { return D(r.t).getTime() >= t0; });
    if (!win.length) {
      base.empty = true; base.runs = []; base.incidents = []; base.stats = {};
      out.push(base); return;
    }

    /* keep only incidents that touch the display window */
    var vis = [];
    incidents.forEach(function (inc) {
      var endT = inc.fixer ? inc.fixer.t : all[all.length - 1].t;
      if (D(endT).getTime() < t0) return;
      var before = inc.first.id === all[0].id;   /* fetched history starts mid-outage */
      var d = null;
      if (!before && inc.fixer) {
        d = Math.round((D(inc.fixer.t) - D(inc.breaker.t)) / 36e5 * 10) / 10;
        allMttr.push(d);
      }
      vis.push({
        broke_at: before ? null : inc.breaker.t,
        breaker: before ? null : inc.breaker,
        fixed_at: inc.fixer ? inc.fixer.t : null,
        fixer: inc.fixer || null,
        failed_runs: inc.fails,
        duration_hours: d,
        ongoing: !inc.fixer,
        started_before_window: before,
        /* clamped to the window purely for drawing the red band */
        band_from: new Date(Math.max(t0,
          D(before ? all[0].t : inc.breaker.t).getTime())).toISOString(),
        band_to: new Date(Math.min(t1,
          D(inc.fixer ? inc.fixer.t : all[all.length - 1].t).getTime())).toISOString()
      });
    });
    vis.reverse();
    if (vis.some(function (i) { return i.ongoing; })) openInc++;
    incCount += vis.length;

    var passes = win.filter(function (r) { return r.pass; }).length;
    var current = win[win.length - 1];
    var lastOk = null;
    for (var i = win.length - 1; i >= 0; i--) { if (win[i].pass) { lastOk = win[i]; break; } }
    if (current.pass) green++;
    totRuns += win.length; totPass += passes;
    var mt = vis.filter(function (i) { return i.duration_hours != null; })
                .map(function (i) { return i.duration_hours; });
    var spanDays = Math.max((D(win[win.length - 1].t) - D(win[0].t)) / DAY, 1);

    base.current = current;
    base.current_status = current.c;
    base.current_pass = current.pass;
    base.last_success = lastOk;
    base.stats = {
      total_runs: win.length, passes: passes, fails: win.length - passes,
      pass_rate: Math.round(1000 * passes / win.length) / 10,
      incident_count: vis.length,
      mttr_hours: mt.length
        ? Math.round(mt.reduce(function (a, b) { return a + b; }, 0) / mt.length * 10) / 10
        : null,
      cadence_per_day: Math.round(win.length / spanDays * 10) / 10,
      history_runs: all.length
    };
    base.incidents = vis;
    base.runs = win;
    out.push(base);
  });

  return {
    window: { from: new Date(t0).toISOString(), to: new Date(t1).toISOString(), days: WINDOW_DAYS },
    totals: {
      workflows: WORKFLOWS.length, green: green, red: WORKFLOWS.length - green,
      runs: totRuns, passes: totPass, fails: totRuns - totPass,
      pass_rate: totRuns ? Math.round(1000 * totPass / totRuns) / 10 : 0,
      open_incidents: openInc, incidents: incCount,
      mttr_hours: allMttr.length
        ? Math.round(allMttr.reduce(function (a, b) { return a + b; }, 0) / allMttr.length * 10) / 10
        : null
    },
    workflows: out
  };
}

/* ═══ 3. emit ════════════════════════════════════════════════════════ */

/* index.html carries an empty JSON island; filling it means the first
   paint is synchronous — no fetch, no spinner, no layout shift. The same
   payload is written to data.json for the Refresh button and for anyone
   consuming the numbers programmatically. */
const ISLAND = /(<script id="ci-data" type="application\/json">)[\s\S]*?(<\/script>)/;

function inline(html, model) {
  /* `</script` inside a JSON island would close the tag early; U+2028/9
     are literal line terminators in JS string context. */
  const safe = JSON.stringify(model)
    .replace(/<\/(script)/gi, "<\\/$1")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  if (!ISLAND.test(html)) {
    throw new Error('index.html has no <script id="ci-data"> island to fill');
  }
  return html.replace(ISLAND, (_m, open, close) => open + safe + close);
}

async function main() {
  const nowMs = Date.now();
  console.log("Fetching " + WORKFLOWS.length + " workflows from " + REPO + "@" + BRANCH +
              (TOKEN ? " (authenticated)" : " (UNAUTHENTICATED — 60 req/hr)"));

  const byFile = await fetchAll();
  const model = derive(byFile, nowMs);
  model.generated_at = new Date(nowMs).toISOString();
  model.repo = REPO;
  model.branch = BRANCH;
  model.source = "https://github.com/blozano-tt/runtime-ci-health";

  const outDir = join(ROOT, OUT_DIR);
  await mkdir(outDir, { recursive: true });

  const template = await readFile(join(ROOT, "index.html"), "utf8");
  await writeFile(join(outDir, "index.html"), inline(template, model));
  await writeFile(join(outDir, "data.json"), JSON.stringify(model, null, 2) + "\n");
  /* Pages would otherwise hand the tree to Jekyll, which drops _-prefixed paths */
  await writeFile(join(outDir, ".nojekyll"), "");

  const t = model.totals;
  console.log("\nGenerated " + OUT_DIR + "/{index.html,data.json} at " + model.generated_at);
  console.log("  " + t.green + "/" + t.workflows + " suites green · " + t.runs + " runs · " +
              t.pass_rate + "% pass · " + t.incidents + " regressions (" +
              t.open_incidents + " open) · MTTR " + t.mttr_hours + "h");
  for (const w of model.workflows) {
    if (w.empty) { console.log("  - " + w.short_name + ": no runs in window"); continue; }
    const i = w.incidents[0];
    console.log("  - " + w.short_name + ": " + w.current_status + " · " +
                w.stats.total_runs + " runs · " + w.stats.incident_count + " regressions" +
                (i ? "  latest: " + (i.breaker ? i.breaker.author_name + " (" + i.breaker.short + ")" : "pre-window") +
                     " -> " + (i.fixer ? i.fixer.author_name + " (" + i.fixer.short + ")" : "STILL OPEN") +
                     (i.duration_hours != null ? " " + i.duration_hours + "h" : "")
                   : ""));
  }
}

main().catch(e => { console.error("\nFAILED: " + (e && e.stack || e)); process.exit(1); });
