# Performance benchmarks

Reproducible, local-only benchmark of the Sedra backend under production-like limits, plus a free Gulf-region
TTFB measurement. Tools live in [`foulad/tools/perf/`](../tools/perf/). Nothing here touches production except the
Gulf measurement, which sends a few dozen GET requests through a public probe network.

Why it exists: on 2026-11-30 `GET /sedra/app/admin/finance` was found to burn about 4 s of CPU on the production
backend (0.5 vCPU, 750 MB, one process shared with background jobs). Every Store API call queued behind it for
1-1.8 s and the admin health report marked storefronts Degraded. This harness reproduces that, measures fixes
(before/after on the same dataset), and provides an opt-in regression gate.

## Quick start

Requirements: a local Postgres (any user that may create databases), the backend's `node_modules`, and a production
build of the branch to measure (`npx medusa build` in `foulad/apps/backend`; the admin UI is not needed:
`DISABLE_MEDUSA_ADMIN=true npx medusa build` takes about 20 s).

```bash
cd foulad/apps/backend
export PERF_DB_URL=postgres://USER:PASSWORD@127.0.0.1:5432     # server URL, no database name; must be local
unset REDIS_URL                                               # the benchmark always uses in-memory modules, like CI

npm run perf:setup -- --profile full --template perf_base     # once: migrate + seed a template database (~3 min)
npm run perf:bench -- --profile full --template perf_base --label baseline   # one run (~6 min; longer when finance is slow)
npm run perf:bench -- --profile full --template perf_base --label after --backend /path/to/other/worktree/foulad/apps/backend
node ../../tools/perf/bench.mjs compare ../../tools/perf/perf-results/baseline-*/result.json ../../tools/perf/perf-results/after-*/result.json
npm run perf:gate                                              # CI-sized regression gate (exit 1 on breach)
```

Each run clones the template (`CREATE DATABASE <template>_run TEMPLATE <template>`), applies the measured branch's
migrations, starts its `.medusa/server` build, runs the workloads, stops the server and drops the clone, so
every branch is measured on identical data. Results go to `foulad/tools/perf/perf-results/<label>-<time>/` (git-ignored; `--out` to change): `result.json`,
`summary.md`, `samples.json` (every request) and `server.log`.

`--backend` points at another checkout's `foulad/apps/backend` (with its own build) to benchmark another branch
against the same template. `node bench.mjs serve` starts the same constrained server for manual debugging.

## Production-like constraints

| Production (Railway) | Benchmark |
| --- | --- |
| 0.5 vCPU | CPU quota 50% of one core (`--cpu-quota`) |
| 750 MB memory | memory limit 750 MB (`--memory-mb`) |
| `NODE_OPTIONS=--max-old-space-size=384` | same (`--node-options`) |
| `NODE_ENV=production`, `MEDUSA_WORKER_MODE=shared`, `DB_POOL_MAX` 5 | same |
| Redis event bus / cache / locking | in-memory modules (`REDIS_URL` is never passed), as in CI |
| Postgres 18, 0.5 vCPU / 512 MB, private network | local Postgres (16 on the reference machine), unconstrained, loopback |

How the limit is applied, in order of preference (the method used is recorded in every result):

1. `systemd-run --scope -p CPUQuota=50% -p MemoryMax=750M` (cgroup v2 with systemd; through passwordless `sudo`
   with `--uid` on GitHub-hosted runners);
2. cgroup v1 directories (`cpu.cfs_quota_us=50000/100000`, `memory.limit_in_bytes`), for containers where
   `/sys/fs/cgroup` is writable but systemd is not running (the reference machine);
3. `taskset -c 0` (one full core, no memory limit): the closest approximation when neither is available; results
   are then optimistic by about 2x on CPU-bound paths.

The database is not constrained, so database-heavy paths are somewhat optimistic compared with production.

## Dataset

`seed.ts` (run by `setup` through `medusa exec`, after the standard demo seed and the seeded test platform admin):

| | `full` profile | `ci` profile |
| --- | ---: | ---: |
| businesses (demo + `perf-biz-NN`, BHD/USD/SAR; every 11th flagged as a test business, plus the `qa-*` ones) | 50 | 20 |
| orders over the last 60 days (skewed towards recent days; 1-4 lines, VAT 10% BHD / 15% SAR, shipping, 3-decimal amounts) | 20,000 | 3,000 |
| orders in the default 30-day finance window | about 11,600 | about 1,700 |
| captured / partially refunded / fully refunded / unpaid / canceled | about 77 / 4 / 3 / 11 / 6 % | same |
| vendor shares with commission (marketplace orders) | about 3,200 | about 800 |
| extra published products in midad-store and foulad-market | 30 each | 10 each |
| Sedra billing accounts (live and sandbox), 6 monthly invoices each, ledger entries | 50 / 300 | 20 / 120 |
| audit log rows in the last 48 h (admin overview) | 20,000 | 3,000 |

The seed is deterministic, refuses `RAILWAY_*` variables, production runtimes and non-local databases, and creates
orders through the order module (so order summaries, tax lines and transactions are real). Not seeded: bookings and
payment collections (finance still runs those queries; they return nothing).

## Workloads

All phases run against one server process, one after another:

1. **Finance versus window size** (`--finance-scaling`, default 1, 3 and 7 days): one finance call per window, alone,
   with the number of orders in the window: shows how the report scales.
2. **Admin reports alone**: `GET /sedra/app/admin/finance` (default 30-day window, as the app calls it) three times
   (cold, then warm), `/sedra/app/admin/overview` three times, `/sedra/app/admin/health` once; sequential, no other
   traffic. CPU time per call comes from the in-process monitor. A call that times out (120 s) is not repeated; if
   the server dies the run stops and records why.
3. **Warm-up**: 10 s of Store API traffic (discarded).
4. **Phase A, Store API only**: open-loop traffic at `--rps` (default 10) for `--duration` seconds (default 60), the
   storefront's own calls for midad-store, foulad-market and noqat: `/store/sedra/tenant`, `/store/sedra/site`,
   `/store/sedra/categories`, `/store/products` (24 per page, the storefront's field list and region) and
   `/store/sedra/delivery-options` (weights 2:2:2:3:1). Latency is measured from the scheduled send time, so a stalled
   server is not hidden by a stalled client (no coordinated omission); requests time out after 30 s.
5. **Phase B, Store API + admin reports**: the same traffic, plus one admin round (finance, overview and health in
   parallel, as the admin app's home does) every `--admin-every` seconds (default 15).

The health report's external probes are pointed at the local server (`SEDRA_PROBE_URLS`), so no public site is
contacted. The admin session is the seeded test platform administrator (`ci-platform-admin-session.ts`), refreshed
once per run against the fresh clone; tokens are never printed.

## Metrics

- Store API p50/p95/p99/max per phase and per endpoint, errors and 30 s timeouts, and the latency of Store requests
  sent while a finance call was running.
- Admin report durations (alone and under load) and CPU time per call.
- Event-loop delay, CPU and memory from `elmon.cjs`, preloaded with `NODE_OPTIONS=--require` (no server code
  change, so it works on every branch): per-second event-loop delay percentiles and max, CPU time, RSS and heap.
  Branches that expose their own event-loop metrics can be cross-checked against it.
- Peak RSS (process) and peak cgroup memory.

## Regression gate

`npm run perf:gate` = `bench.mjs gate --profile ci`: sets up the `ci` template if missing (about 80 s), runs the
workloads with 5 req/s and 20 s phases, and checks [`thresholds.json`](../tools/perf/thresholds.json). It fails when
the server crashes or when any threshold is exceeded:

| check (ci profile, about 1,700 orders in the finance window) | threshold |
| --- | ---: |
| server stays up | required |
| finance alone, warm | 8,000 ms |
| overview alone, warm | 1,000 ms |
| Store p95, Store only | 1,000 ms |
| Store p95 while admin reports run | 8,000 ms |
| max event-loop delay while admin reports run | 2,000 ms |
| Store errors / admin errors | 0 / 0 |

The thresholds are about 2x what PR #66 measures on the reference machine (shared CI runners are noisy): they fail
`foulad/main` at `12f1745b4` and pass #66 (see Results). Tighten them towards the targets below as finance gets
faster and a few CI runs show the real spread.

### Proposed CI job (not added)

Add, after "Production build" in the existing `backend` job of `.github/workflows/foulad-ci.yml` (it already has
Postgres, `node_modules` and the build, so only the gate's own time is added):

```yaml
      - name: Performance gate (opt-in; ci dataset, 0.5 CPU / 750 MB)
        if: contains(github.event.pull_request.labels.*.name, 'perf') || github.event_name == 'workflow_dispatch'
        # CI_PG_USER / CI_PG_PASSWORD: the credentials of this job's Postgres service (set in the job env; never written here).
        env: { PERF_DB_URL: "postgres://${{ env.CI_PG_USER }}:${{ env.CI_PG_PASSWORD }}@localhost:55432", REDIS_URL: "" }
        # The seed secrets (throwaway sessions) stay outside the uploaded directory.
        run: npm run perf:gate -- --out /tmp/perf-results --secrets /tmp/perf-seed-secrets.json
      - uses: actions/upload-artifact@v4
        if: always()
        with: { name: perf-results, path: /tmp/perf-results, if-no-files-found: ignore, retention-days: 30 }
```

Cost: about 3.5 minutes per run with #66 (about 80 s to seed the ci template, then 1 min 43 s measured locally);
on current `foulad/main` about 6 minutes because finance is slow. `sfoulad/sedra` is a public repository,
and GitHub-hosted standard runners are free for public repositories, so this uses no paid minutes. If the repository
becomes private, minutes count against the account's included quota (2,000 min/month on GitHub Free); keep it
label-triggered then. Runners have 4 vCPUs and are noisy neighbours, so treat a single failure as a signal to re-run,
not as proof.

## Gulf-region TTFB (no spending)

`node foulad/tools/perf/gulf-ttfb.mjs --repeat 2` uses the free [Globalping](https://globalping.io) API (no account;
anonymous limit 250 probe tests per hour). It runs one HTTP GET measurement per target from the same probe set:
Bahrain 2, UAE 2, Saudi Arabia 2, Kuwait 1, Qatar 1, Oman 1, Germany 1, Netherlands 1, UK 1, US 2 (6 targets x 14
probes x 2 rounds = 168 probe tests, 12 measurements). Targets: `midad.sedra.one/`, `market.sedra.one/`,
`foulad.sedra.one/`, `sedra.one/fouladstore`, `api.sedra.one/health` (Railway edge directly, no Cloudflare) and
`midad.sedra.one/health` (answered by the Worker itself, no backend call). The Worker-to-Railway share of a page is
`page firstByte - Worker-only firstByte` for the same probe. Colo comes from `cf-ray`.

If the probe network is unreachable, use the colo and timing fields from the storefront Worker's request logs in
Workers Observability (the AR-13 logging added by the storefront performance work) instead.

## Results (2026-11-30)

Reference machine: shared 4-core Linux container (load average 5-10 from other work during the runs, so expect
+-20% run-to-run noise on Store latencies), local Postgres 16, Node 22.23, cgroup v1 limits (50% of one core,
750 MB, `--max-old-space-size=384`). Raw results: `result.json` per run (not committed).

### ci profile (3,000 orders, 1,723 in the default 30-day finance window), 10 Store req/s, 60 s phases

Same template database for every variant; "#66+#68" is a local merge of the two heads (clean, `dc7ca6b05`).

| metric | `foulad/main` 12f1745b4 | #66 c808c3bf5 (finance + health) | #68 4b057e42e (startup + hot paths) | #66 + #68 |
| --- | ---: | ---: | ---: | ---: |
| finance alone, 30-day window, warm | 39.8 s (19.9 s CPU) | 2.7 s (1.7 s CPU) | 38.2 s (19.3 s CPU) | 3.6 s (1.8 s CPU) |
| finance alone, 1 / 3 / 7-day window (120 / 300 / 554 orders) | 5.4 / 8.8 / 12.6 s | 1.1 / 0.5 / 1.3 s | 5.1 / 7.0 / 12.6 s | 0.7 / 1.2 / 0.8 s |
| longest event-loop block during one finance call | 2.2 s | 0.7 s | 2.1 s | 0.9 s |
| Store p95 / p99, Store only (A) | 404 / 622 ms | 380 / 796 ms | 488 / 922 ms | 390 / 881 ms |
| Store p50 / p95 / p99, with admin reports every 15 s (B) | 30 s timeouts (341 of 600 failed) | 452 / 3,568 / 4,060 ms, 0 errors | 30 s timeouts (346 of 600 failed) | 465 / 3,638 / 4,456 ms, 0 errors |
| Store p95 / p99 for requests sent while finance ran | 30.0 / 30.0 s | 3.9 / 4.3 s | 30.0 / 30.0 s | 4.2 / 4.7 s |
| finance under Store load, p50 | 51.9 s | 6.3 s | 50.9 s | 5.4 s |
| event-loop delay, phase B: max (= p99 of per-second p99) | 2,512 ms | 682 ms | 2,192 ms | 703 ms |
| event-loop p99 of per-second p99, phase A | 222 ms | 200 ms | 307 ms | 331 ms |
| peak RSS | 525 MB | 471 MB | 516 MB | 470 MB |
| boot to healthy (under the limit) | 14.1 s | 14.2 s | 15.1 s | 13.1 s |

Reading: #66 removes the outage (no timeouts; finance 12-15x cheaper) but finance still blocks the event loop in
roughly 0.7-0.9 s slices, so Store p95 rises from about 0.4 s to about 3.6 s while reports run. #68 does not change
finance and its hot-path gains are within this machine's noise at 10 req/s. Calibration: on `foulad/main` finance
costs about 3.3 s of CPU for 120 orders in the window and about 20 s for 1,700, so the 4 s CPU seen in production
corresponds to roughly 150 orders in the 30-day window.

### full profile (20,000 orders, 11,610 in the default 30-day window)

| | `foulad/main` | #66 c808c3bf5 | #66 + #68 |
| --- | ---: | ---: | ---: |
| finance, 1-day window (about 830 orders) | 23.4 s | 2.4 s | 2.1 s |
| finance, 3-day window (about 1,930 orders) | 43.4 s | 3.6 s | 3.0 s |
| finance, 7-day window (about 3,720 orders) | 90.2 s | 6.7 s | 6.7 s |
| finance, default 30-day window | client timeout at 120 s, then **V8 heap out of memory: process crash** | **heap out of memory: crash** (about 20 s in) | **heap out of memory: crash** |

At about 11,600 orders in the window the finance report still exhausts the 384 MB heap with #66, which in
production would restart the shared API + worker process. The report needs a memory bound (aggregate in SQL or
stream in pages and cap rows) before order volume reaches that level; until then, keep the admin app's default
window small.

### Regression gate

`bench.mjs gate --profile ci` (5 req/s, 20 s phases): `foulad/main` fails 4 checks (finance 39.4 s, Store p95 with
admin 30 s, event-loop 2.2 s, 40 Store errors); #66 passes all (finance 3.7 s, Store p95 with admin 2.1 s,
event-loop 0.62 s, 0 errors) in 1 min 43 s with an existing template.

### Gulf TTFB (Globalping, 2026-11-30 10:34 UTC, 2 rounds, medians, ms; first visit = DNS + TCP + TLS + server time)

Cells are firstByte (request sent to first byte) / full first-visit TTFB.

| probe country (probes) | Cloudflare colo(s) seen | Worker only (`midad/health`) | midad.sedra.one | market.sedra.one | foulad.sedra.one | sedra.one/fouladstore | api.sedra.one/health (Railway, no CDN) | Worker to Railway share of page firstByte |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Bahrain (2) | BAH | 28 / 108 | 985 / 999 | 1,317 / 1,338 | 1,928 / 1,946 | 1,586 / 1,609 | 123 / 421 | 98% |
| UAE (2) | MCT, AMS, ZRH, MRS | 147 / 397 | 597 / 846 | 1,433 / 1,771 | 1,409 / 1,668 | 2,341 / 2,638 | 250 / 509 | 88% |
| Saudi Arabia (2) | MXP, ZRH, MRS, LHR | 165 / 393 | 727 / 910 | 1,363 / 1,555 | 2,012 / 2,260 | 2,277 / 2,524 | 83 / 363 | 86% |
| Kuwait (1) | KWI | 86 / 345 | 1,022 / 1,170 | 1,614 / 1,740 | 1,466 / 1,546 | 1,896 / 1,919 | 87 / 373 | 94% |
| Qatar (1) | MRS | 128 / 396 | 753 / 926 | 1,138 / 1,395 | 2,061 / 2,289 | 1,788 / 2,033 | 115 / 445 | 89% |
| Oman (1) | MCT | 41 / 104 | 1,154 / 1,175 | 1,295 / 1,343 | 1,424 / 1,564 | 1,925 / 1,970 | 257 / 677 | 49% |
| Germany (1) | FRA | 90 / 140 | 630 / 687 | 1,526 / 1,581 | 1,563 / 1,614 | 1,125 / 1,188 | 19 / 110 | 93% |
| Netherlands (1) | AMS | 71 / 99 | 692 / 707 | 1,386 / 1,409 | 1,741 / 1,764 | 1,895 / 1,913 | 9 / 34 | 92% |
| UK (1) | LHR | 44 / 73 | 394 / 417 | 1,287 / 1,323 | 1,868 / 1,902 | 2,052 / 2,076 | 19 / 69 | 97% |
| US (2) | DUB, LAX | 48 / 98 | 435 / 459 | 1,556 / 1,597 | 2,048 / 2,085 | 1,576 / 1,620 | 86 / 154 | 96% |

Findings:

- Pages take 0.6-2.3 s to the first byte from everywhere, Europe and the US included; Amsterdam, next to the
  backend, is no faster than Bahrain. Geography is not the bottleneck: 86-98% of a page's server time is spent
  after the Worker starts (its sequential Store API calls to Railway and the backend's own time), a single
  Gulf-to-Amsterdam round trip is only about 80-250 ms (`api.sedra.one/health`).
- Bahrain, Kuwait and Oman are served from local colos (BAH, KWI, MCT). Probes in the UAE, Saudi Arabia and Qatar
  were routed to European colos (MRS, ZRH, MXP, AMS, LHR), which adds about 100-140 ms per first visit even for
  Worker-only responses; that is ISP / Cloudflare-plan routing, not something the application controls.
- `api.sedra.one` is served by Railway's edge directly (no Cloudflare); its edge nearest to Gulf probes varied
  (ams1, sin1, cdg1, zrh1).

### Targets

| metric (production limits) | target |
| --- | --- |
| Store API p95, normal traffic | under 500 ms at the server |
| Store API p95 while admin reports run | under 1 s (no request queued behind a report for more than about 200 ms) |
| finance report, 30-day window, up to 2,000 orders | under 1.5 s, no single event-loop block over 200 ms |
| finance report at 20,000 orders | completes (or refuses with a clear "narrow the period") without crashing |
| storefront home page firstByte, Gulf | under 600 ms (fewer sequential backend calls, edge caching) |

## Gate load, local measurement (2026-12-16, PR 365)

The storefront Worker reads Core's `GET /store/sedra/storefront-state` once per page view (see `storefront.md`, "Live
publication gate"). What follows was measured on ONE developer container (client, Core and Postgres 16 on the same
machine, no network, no Worker), with `apps/backend/integration-tests/bench/storefront-state-load.spec.ts` (opt-in, not
part of CI; its header has the command). 8 published businesses, requests spread over them, SQL statements counted with
`pg_stat_statements`, two full runs (ranges below are across the two runs). It says how much SQL a call costs and how
latency behaves relative to the other reads; **it is not a capacity or latency statement about staging or production.**

| scenario | concurrency | p50 / p95 / p99 (ms) | calls/s | SQL statements per call |
| --- | --- | --- | --- | --- |
| gate, `?stamp=0` (what the Worker sends without `HTML_CACHE`) | 1 | 12-13 / 16-21 / 19-24 | 73-79 | 7 |
| gate, `?stamp=0` | 16 | 99-115 / 151-160 / 182-195 | 136-152 | 4.5 (single flight shares work) |
| gate with the stamp (`HTML_CACHE` form) | 1 | 10-11 / 14-19 / 16-23 | 83-95 | 9 |
| tenant read, no stamp (after this change) | 1 | 11-13 / 14-20 / 16-26 | 73-91 | 8 |
| tenant read, no stamp | 16 | 136-139 / 169-194 / 190-210 | 109-116 | 8.0 |
| tenant read with `?stamp=1` (what every read did before) | 1 | 10 / 15 / 16-18 | 91-93 | 8 |
| tenant read with `?stamp=1` | 16 | 132-138 / 152-186 / 173-201 | 111-120 | 8.0 |

What the 7 statements of a gate call are: the publishable key and its sales channel (2, Medusa's own middleware), sales
channel to business link, business row, website row, verification row, and the enforcement policy table (1, new: the
policy memo was removed, so this read happens on every call). With 16 concurrent callers on this one machine the latency
is queueing on a saturated box, not a property of the route.

Reading the figures honestly:

- The catalog stamp is memoised 10 s per business, so inside a 300-call run the stamp query ran about once per business and
  the "before" tenant read (`?stamp=1`) shows no extra statements here. What the change removes is one stamp computation per
  business per 10 s per Core process (a transaction plus the stamp SQL; 14-17 ms on the 9,500-product synthetic catalogue
  in `storefront.md`) on a path whose result the Worker never reads. The local run cannot show that saving, and does not
  claim it.
- The gate adds 1 statement per call compared with the memoised policy (6 to 7), by owner decision.
- Not measured, and not measurable from this environment: Core CPU under production traffic, connection-pool use per page
  view, latency from a Worker location to Core, and a run with many shoppers behind one NAT address through the real
  Worker (the 429 behaviour is covered by unit tests, not by a load run).

### Extended local runs for PR 365 (N-C, B5; opt-in)

`integration-tests/bench/storefront-state-load.spec.ts` has four more opt-in cases (`BENCH_N365=1`, optionally
`BENCH_POOL_MAX=5` to cap the knex pool like production's `DB_POOL_MAX` default; run with `-t N365`, or `-t "B5 gate cost"`
for the gate cost alone): gate cost at 1, 16 and 64 concurrent with Core and Postgres CPU and pool use, shared-IP reads
signed and unsigned, the 64-computation cap (natural and with an injected slow computation), and the single-flight
staleness after an unpublish or suspension. The load comes from a separate process (`bench/load-client.js`) so Core's CPU is
not mixed with the client's. They never run in CI. The figures are local and single container; the write-up is in the PR 365
comment, not here, so no number in this file claims staging or production capacity.

### Staging measurement plan (not run)

Before the Worker deploy, on staging with the Workers pointed at it:

1. Record Core CPU, Postgres connections in use and pool wait for 10 minutes of idle baseline.
2. Replay a page-view mix (home, products, product, cart, checkout) at the expected peak, for example 20 and 50 page
   views a second across 8 businesses, with the gate on; record `server-timing` / the `storefront.request` log
   (`core_ms`, `calls`), gate p50/p95/p99 as seen from the Worker, Core CPU and pool use per page view, and the count of
   `storefront_state_timeout` / `storefront_state_busy` answers (expected 0).
3. Repeat with the Workers signing the IP (`SEDRA_STOREFRONT_IP_SECRET` set on both) and 200 simulated shoppers on one
   address checking out: expect no 429 on `/store/sedra/tenant`.
4. Compare with the same replay on the previous Worker (no gate) to get the per-page-view increase.
Accept when gate p95 stays well under its 2 s limit, there is no timeout or busy answer, and pool use leaves headroom.
