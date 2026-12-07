# Storefront Worker performance and the Rust boundary (2026-12-07)

Scope: the merchant storefront Worker (`foulad/apps/storefront`, deployed as `sedra-sites` and the brand Workers),
under the owner's Rust Engineering brief. It reuses Sedra Marketing's Rust evidence
(`sfoulad/sedra-marketing` docs/BENCHMARK.md) and toolchain (Rust 1.100.1, wasm32, the same release profile); that
evaluation is not repeated.

## Method

- `bench/profile.mjs` bundles the Worker exactly as the test harness does and calls its fetch handler in-process on V8 (the engine
  workerd uses) against canned Store API replies for a 48-product catalogue. That isolates the Worker's own work (routing, JSON parsing,
  rendering, escaping, encoding) from the fixture server. `BENCH_BASE=<commit>` runs another commit's `src/`, and the builds are
  interleaved per round.
- CPU is the process's user+system time per request. These are local numbers, not production. Per-request log lines are muted while
  timing. Cloudflare's metered CPU, production latency, cold start and memory were not measured, so they are not claimed.
- `node --cpu-prof` on the same bench gave the profile below.

## Where the CPU goes (before this change)

| Share of Worker CPU | What |
|---|---|
| about 20% | Hono JSX rendering (string building, escaping) |
| about 9% | `JSON.parse` of Core replies (`edge.ts` re-parses each cached body so callers get their own objects) |
| about 8% | Hono's `<link>` hoisting: every `<link>` registers a callback that rewrites the whole finished page (`replaceAll` + `replace`), about 10 per page |
| about 4% | theme CSS and contrast maths, recomputed on every page although they depend only on the store's theme |
| the rest | runtime Request/Response/encoding, GC, i18n `Intl` formatting, routing |

## Change in this PR (no Rust)

1. `HeadLink`: `<link>` tags in `<head>` are written as escaped strings. The tags were already in `<head>`, so Hono's hoisting did nothing for them except cost CPU.
2. The theme stylesheet is memoised per (theme, Arabic heading font), bounded at 64 entries. Strings are immutable, so a request cannot change another request's result.

The HTML is byte-identical. Eight pages were snapshotted before and after: home in English and Arabic, listing, product, search, cart,
sign-in, and a content page. The unit suite passes 474/474 and the typecheck is clean. Apart from those two changes, rendering,
caching, prices, stock, sessions and checkout are unchanged.

Five rounds of 2000 requests per route after 300 warm-up requests. Each cell is the median, with the lowest and highest round in brackets.

| Route | main: CPU µs | this PR: CPU µs | main: p50 ms | this PR: p50 ms |
|---|---:|---:|---:|---:|
| home EN | 1790 (1449–1996) | 1434 (1296–1737) | 1.484 | 1.080 |
| home AR | 1833 (1575–2034) | 1397 (1305–1584) | 1.505 | 1.025 |
| products listing | 2023 (1882–2326) | 1758 (1548–1816) | 1.610 | 1.341 |
| product page | 1930 (1853–2150) | 1630 (1437–1784) | 1.489 | 1.287 |
| search | 756 (653–889) | 473 (366–598) | 0.624 | 0.391 |
| cart (empty) | 939 (870–1001) | 635 (495–737) | 0.746 | 0.501 |
| sitemap.xml (control, unchanged code) | 500 (449–576) | 487 (422–572) | 0.311 | 0.304 |
| robots.txt (control) | 40 | 38 | 0.029 | 0.028 |

HTML pages use 13–37% less CPU. The control routes did not change, which is the expected result.

## The Rust/Wasm boundary: measured, not adopted for page rendering

`bench/wasm-probe` takes the largest self-contained job a Rust module could own: parse a `/store/products` reply and render the product
grid. It runs that job in V8 and in Rust compiled to Wasm (serde, typed structs that skip unused fields, the Marketing release profile),
with the string crossing both ways. The output is identical.

| 48 products, 32 KB in, 10 KB out | run 1: CPU µs per call | run 2: CPU µs per call |
|---|---:|---:|
| V8 (`JSON.parse` + template) | 100.4 | 111.6 |
| Rust/Wasm (copy in, serde, render, copy out) | 107.5 | 108.4 |
| of which V8 `JSON.parse` alone | 67.0 | 82.8 |

What this means:
- The two are the same within run-to-run noise (about ±7%). V8's `JSON.parse` is most of the data cost, and Wasm gains nothing measurable once the data has to cross the boundary.
- Rust pays off only when the whole response is built inside Wasm from bytes. Marketing can do that because its pages are
  pre-rendered at build time. Storefront pages cannot be: prices, stock, sessions and checkout must stay live.
- Moving page rendering into Rust would mean porting every page template, the i18n dictionary and BHD/Arabic-numeral `Intl`
  formatting. Those templates are under active change (D16, D17). The remaining JSX overhead it could remove is about 0.2–0.4 ms of CPU
  per page. Against that, Marketing measured a cold start about 1 ms slower and a compressed bundle more than three times larger.
- That is not low-risk scope, so it is not proposed now.

Where Rust/Wasm is the better tool is CPU-heavy jobs that stay inside one module from input to output: catalogue CSV import and export,
PDF generation and bulk transforms (brief priority 3).

## Reproduce

```bash
cd foulad/apps/storefront && BENCH_BASE=origin/foulad/main node bench/profile.mjs
```

```bash
cd foulad/apps/storefront/bench/wasm-probe && cargo build --release --target wasm32-unknown-unknown && node bench.mjs target/wasm32-unknown-unknown/release/probe.wasm
```
