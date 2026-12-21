# Storefront Smart Placement benchmark (plan and owner console checklist)

Owner decision (2026-11-30): **benchmark Smart Placement before enabling it.** Nothing in this plan changes a
production Worker, a route, a domain or any Cloudflare setting. It uses three throw-away benchmark Workers on
`workers.dev`, deployed and deleted by the owner.

> **Current state, for the owner's attention.** `apps/storefront/wrangler.jsonc` already sets
> `"placement": { "mode": "smart" }` at the top level (since the storefront foundation commit), and every environment
> (foulad, midad, market, sites) inherits it. So the production storefront Workers run with Smart Placement whenever
> they are deployed. This lane did not change that: removing it would itself be a production setting change. If the
> decision means "off until benchmarked", turning it off is a one-line change to `wrangler.jsonc` (`"mode": "off"`)
> followed by a protected deploy, which is the owner's call.

## What is compared

| Arm | Worker | `placement` |
|---|---|---|
| on | `sedra-bench-placement-on` | `{ "mode": "smart" }` |
| off | `sedra-bench-placement-off` | `{ "mode": "off" }` (runs in the data centre that received the request) |
| targeted (optional) | `sedra-bench-placement-targeted` | `{ "mode": "targeted", "hostname": "api.sedra.one" }` |

All three run the same storefront code from the same commit, against the production Store API
(`https://api.sedra.one`) with the foulad business's public publishable key, `HTML_CACHE` unset. Config:
`apps/storefront/bench/wrangler.bench.jsonc` (workers.dev only, no routes, no bindings). Reads are anonymous public
GETs only (home, product list, a product page, search form).

Two passes:

1. **Core-bound** (`EDGE_CACHE=0`): every page view makes its Core reads. This is where placement matters most
   (a page makes 2 rounds of 3-5 Core calls).
2. **As shipped** (edge cache on): on `workers.dev` the Cache API is a no-op, so this pass only shows the isolate
   cache. Treat it as indicative; the real cached behaviour is read from production logs (below).

## Vantage points

Run the script from each, for at least 30 rounds, at two times of day (Gulf evening peak and early morning):

| Region | Suggested host | Why |
|---|---|---|
| Bahrain (primary) | AWS `me-south-1` (Bahrain) EC2 `t4g.nano`, or a machine on a Bahraini ISP (Batelco, Zain, STC) | Main market |
| UAE | AWS `me-central-1` (UAE) | GCC |
| Saudi Arabia | Google Cloud `me-central2` (Dammam) | GCC |
| Kuwait / Qatar / Oman (optional) | Any VPS or a shopper's laptop on a local ISP | GCC coverage |
| Europe (near the API) | AWS `eu-west-1` or `eu-central-1` | Control: placement should change little here |
| India | AWS `ap-south-1` (Mumbai) | Large diaspora traffic |
| US East | AWS `us-east-1` | Far control |

A cloud machine in the region measures datacentre-to-Cloudflare paths; a home ISP measurement is closer to shoppers.
Do at least one Bahrain ISP run.

## Owner console checklist

Needs: a Cloudflare API token with Workers Scripts Edit on the account (not the production deploy token in the
`production-deploy` environment), Node 22, and a checkout of the branch.

1. Deploy the three benchmark Workers (core-bound pass):
   ```bash
   cd foulad/apps/storefront && npm ci
   # EDGE_HEALTH_TOKEN: a throwaway random value (32+ characters) for this benchmark only. The Worker adds
   # Server-Timing only to a request carrying it (header x-sedra-debug), passed to the script as --debug-token.
   npx wrangler deploy -c bench/wrangler.bench.jsonc --env on       --var EDGE_CACHE:0 --var EDGE_HEALTH_TOKEN:<token>
   npx wrangler deploy -c bench/wrangler.bench.jsonc --env off      --var EDGE_CACHE:0 --var EDGE_HEALTH_TOKEN:<token>
   npx wrangler deploy -c bench/wrangler.bench.jsonc --env targeted --var EDGE_CACHE:0 --var EDGE_HEALTH_TOKEN:<token>   # optional
   ```
   Note the three `https://sedra-bench-placement-*.<account>.workers.dev` URLs.
2. Wait about 15 minutes and send some traffic first (step 3 with `--rounds 20`, discard it): Smart Placement needs
   traffic before it decides to move the Worker. In the dashboard, Workers > `sedra-bench-placement-on` > Settings >
   Placement should then say the Worker is placed (and the response header `cf-placement: remote-XXX` appears).
3. On each vantage machine (it needs only Node 20+ and this one file, `bench/placement-bench.mjs`):
   ```bash
   node placement-bench.mjs --label BH-me-south-1-evening \
     --target on=https://sedra-bench-placement-on.<account>.workers.dev \
     --target off=https://sedra-bench-placement-off.<account>.workers.dev \
     --target targeted=https://sedra-bench-placement-targeted.<account>.workers.dev \
     --paths /,/products,/products/<a real handle>,/search --rounds 30 --debug-token <token> --out BH-evening.json
   ```
   Requests are 1.1 s apart, so one machine stays under Core's tenant limit (60 a minute per IP); a run of
   30 rounds x 4 paths x 3 targets takes about 7 minutes.
4. Redeploy without `--var EDGE_CACHE:0` (as-shipped pass) and repeat step 3 from Bahrain and Europe.
5. Merge the results: `node bench/placement-bench.mjs --compare *.json`.
6. Delete the benchmark Workers: `npx wrangler delete -c bench/wrangler.bench.jsonc --env on` (and `off`,
   `targeted`), or in the dashboard. Revoke the benchmark token.

## What the script records

Per request: time to first byte and total time seen by the client, HTTP status, the answering data centre (`cf-ray`
suffix, e.g. BAH), the `cf-placement` header (`remote-<colo>` when Smart Placement moved the Worker, `local-<colo>`
when it did not), and, with `--debug-token`, the Worker's own `Server-Timing` (`total`, slowest `core` call, cache result). The summary has
p50/p95 TTFB and total, p50 Worker time and Core time, error counts, colos and placement values, per arm and path.
Arms and paths are interleaved and shuffled every round, so network drift affects all arms alike.

## Reading the result and the decision rule (proposal for the owner)

- Primary metric: **p50 and p95 TTFB from Bahrain**, core-bound pass, product page and home.
- Enable Smart Placement (keep `"smart"`) only if, from Bahrain and the other GCC vantage points, it lowers p50 TTFB
  by at least 15 % (or 50 ms) and does not raise p95, and no region gets worse by more than 10 %.
- If `targeted` beats `smart` consistently, consider it instead (placement is fixed and does not depend on traffic).
- If `off` is equal or better from the GCC, set `"mode": "off"` and keep the cache at the shopper's edge.
- Error counts must be zero in every arm; any 5xx invalidates the run.

## Production confirmation after a decision

Whatever is chosen, confirm with real traffic in Workers Observability: filter `msg = storefront.request`, group by
`colo` and `country` (BH, SA, AE, KW, QA, OM), compare p50/p95 of `ms` and `core_ms` for a week before and after.
The storefront already logs these fields; no change is needed.

## Cost

Three Workers on the existing Workers Paid plan; a full run is a few thousand requests and Core reads, well inside the
included quota. A small cloud machine in each region for an hour costs cents; stop or delete it afterwards.
