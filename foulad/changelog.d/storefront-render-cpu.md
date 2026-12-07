### Storefront
- Pages render with 13–37% less CPU and byte-identical HTML. `<link>` tags in `<head>` are no longer hoisted by rewriting the whole page once per tag, and the theme stylesheet is memoised per theme. A benchmark (`bench/profile.mjs`) and the Rust/Wasm boundary measurement are in `docs/evidence/storefront-performance.md`.
