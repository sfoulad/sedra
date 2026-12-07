// Rust/Wasm boundary probe (evidence only, not shipped): the same product-grid job, parse a /store/products reply
// and render cards, in V8 and in Rust compiled to Wasm, with the string crossing both ways. Output must be identical.
//
//   cargo build --release --target wasm32-unknown-unknown
//   node bench.mjs target/wasm32-unknown-unknown/release/probe.wasm
import { readFileSync } from "node:fs"
import { product } from "../../test/helpers/harness.mjs"
const wasm = (await WebAssembly.instantiate(readFileSync(process.argv[2]))).instance.exports
const products = Array.from({ length: 48 }, (_, i) => product(`item-${i}`, 1 + i * 0.25, i % 7, { description: `A sturdy item number ${i}, `.repeat(8), thumbnail: `https://cdn.test/p/${i}.jpg`, images: [{ id: `img_${i}`, url: `https://cdn.test/p/${i}.jpg` }], metadata: { title_ar: `منتج ${i}` } }))
const text = JSON.stringify({ products, count: 48 })
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
const js = () => {
  const l = JSON.parse(text); let o = '<div class="grid">'
  for (const x of l.products) { const v = x.variants[0]; const t = x.thumbnail ?? x.images[0]?.url
    o += `<a class="card" href="/products/${esc(x.handle)}"><div class="img">${t ? `<img src="${esc(t)}" alt="${esc(x.title)}" loading="lazy"/>` : ""}</div><div class="body"><h3>${esc(x.title)}</h3><p class="price">BHD ${(v?.calculated_price?.calculated_amount ?? 0).toFixed(3)}</p>${(v?.inventory_quantity ?? 0) <= 0 ? '<p class="muted">Sold out</p>' : ""}</div></a>` }
  return o + "</div>" }
const enc = new TextEncoder(), dec = new TextDecoder()
const rs = () => {
  const max = text.length * 3, p = wasm.alloc(max)
  const { written } = enc.encodeInto(text, new Uint8Array(wasm.memory.buffer, p, max))
  const n = wasm.cards(p, written); wasm.dealloc(p, max)
  return dec.decode(new Uint8Array(wasm.memory.buffer, wasm.out_ptr(), n)) }
if (js() !== rs()) { console.log("OUTPUT DIFFERS"); console.log(js().slice(0, 300)); console.log(rs().slice(0, 300)) }
const time = (f, n = 20000) => { for (let i = 0; i < 2000; i++) f(); const c = process.cpuUsage(); for (let i = 0; i < n; i++) f(); const d = process.cpuUsage(c); return (d.user + d.system) / n }
const r = { js: [], rust: [] }
for (let k = 0; k < 5; k++) { r.js.push(time(js)); r.rust.push(time(rs)) }
const med = (a) => a.sort((x, y) => x - y)[2].toFixed(1)
console.log(`input ${text.length} bytes, output ${js().length} chars; CPU µs per call, median of 5: V8 JS ${med(r.js)}  Rust/Wasm ${med(r.rust)}`)
const parseOnly = time(() => JSON.parse(text)); console.log(`of which V8 JSON.parse alone: ${parseOnly.toFixed(1)} µs`)
