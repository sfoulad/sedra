/**
 * CSS for the Theme Store variant vocabulary. Colours come from the base theme tokens (contrast enforced at render in
 * views.tsx themeTokens: --on-primary, --on-accent, --accent-ink, --primary-ink, --on-grad), so nothing here is a raw colour
 * except the white-on-photo hero text over its dark scrim. No per-theme code: each manifest
 * variant is a body class (`v-<slot>-<value>`) and these rules style it. Mobile first: the base rules are for phones,
 * `min-width` rules adapt to tablet and desktop. Pure strings; nothing here runs in the browser.
 */
/** Shared by every Theme Store theme (body class `tsv`): quiet cards, tighter rhythm, no hover lift. */
const TSV = `.tsv .block{margin:22px 0}.tsv .card:hover{transform:none;box-shadow:none}.tsv .card:hover .img img{transform:none}
.tsv .sec-head{margin-bottom:2px}.tsv .sec-head h2{font-size:clamp(18px,4.6vw,24px);margin:0}.tsv .sec-head .more{display:inline-flex;align-items:center;min-height:44px;color:var(--text);font-weight:600;text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px}
.tsv .card .img{background:var(--surface)}`

const ANNOUNCEMENT = `.v-announcement-slim .bar{font-size:12.5px;line-height:1.4;padding:6px 16px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}`

const HEADER = `@media (max-width:760px){.v-header-minimal header.site .wrap.hdr,.v-header-search header.site .wrap.hdr{flex-wrap:wrap;padding-bottom:10px;row-gap:0}.v-header-minimal .hdr form.search,.v-header-search .hdr form.search{display:flex!important;order:9;flex:1 0 100%;max-width:none;min-width:0}.v-header-minimal .hdr a.icon.mob,.v-header-search .hdr a.icon.mob{display:none!important}}
.v-header-minimal .hdr input,.v-header-search .hdr input{min-height:44px;background:var(--surface);color:var(--text);border:1px solid var(--line)}.v-header-search .hdr input{border-radius:999px;padding-inline:18px;background:var(--bg)}
.v-header-minimal .logo{font-size:18px;letter-spacing:0}
.v-header-centered .hdr .logo{font-family:var(--head);font-weight:500;letter-spacing:.02em}
@media (min-width:761px){.v-header-centered .hdr{position:relative}.v-header-centered .hdr .logo{position:absolute;left:50%;transform:translateX(-50%);max-width:40%;font-size:24px}.v-header-centered .hdr form.search{display:none!important}.v-header-centered .hdr a.icon.mob{display:inline-flex!important}}`

const HERO = `.v-hero-none .hero,.v-hero-compact .hero{padding:14px 0 2px;text-align:start}.v-hero-none .hero h1,.v-hero-compact .hero h1{font-size:clamp(20px,5vw,28px);margin:0 0 4px}.v-hero-none .hero .lead,.v-hero-compact .hero .lead{font-size:15px}
.v-hero-none .hero.with-image,.v-hero-none .hero.bg-gradient,.v-hero-compact .hero.bg-gradient{background:none;color:inherit;padding:14px 0 2px}.v-hero-none .hero.with-image p{color:var(--muted)}.v-hero-none .hero-bg,.v-hero-none .hero.has-img::before{display:none}.v-hero-none .hero.with-image.has-img{overflow:visible}.v-hero-none .hero-split img{display:none}.v-hero-none .hero-split{grid-template-columns:1fr}
.v-hero-compact .hero.with-image{padding:20px 16px;min-height:0}.v-hero-compact .hero .lead{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.v-hero-image-4x5 .hero:not(.hero-split){padding:28px 0 6px}.v-hero-image-4x5 .hero:not(.hero-split) h1{font-size:clamp(26px,7vw,44px);font-weight:500;line-height:1.15}
.v-hero-image-4x5 .hero-split{grid-template-columns:1fr;gap:0;padding:0;position:relative;margin:0 -16px 6px}
.v-hero-image-4x5 .hero-split img{width:100%;aspect-ratio:4/5;max-height:52vh;object-fit:cover;border-radius:0}
.v-hero-image-4x5 .hero-split .hero-text{position:absolute;inset-inline:0;bottom:0;padding:40px 16px 16px;background:linear-gradient(rgba(0,0,0,0),rgba(0,0,0,.72) 40px,rgba(0,0,0,.78));color:#fff}
.v-hero-image-4x5 .hero-split h1{font-size:clamp(26px,7vw,52px);font-weight:500;line-height:1.1;margin:0 0 6px}.v-hero-image-4x5 .hero-split .lead,.v-hero-image-4x5 .hero-split .eyebrow{color:#fff}
.v-hero-image-4x5 .hero-split .ctas{margin-top:10px}.v-hero-image-4x5 .hero-split .btn{background:#fff;color:#111;min-height:44px}.v-hero-image-4x5 .hero-split .btn.ghost{background:transparent;color:#fff;border-color:rgba(255,255,255,.75)}
@media (min-width:761px){.v-hero-image-4x5 .hero-split{grid-template-columns:1fr 1fr;gap:40px;align-items:end;margin:24px 0}.v-hero-image-4x5 .hero-split img{order:-1;max-height:76vh}.v-hero-image-4x5 .hero-split .hero-text{position:static;background:none;color:inherit;padding:0 0 24px}.v-hero-image-4x5 .hero-split .lead{color:var(--muted)}.v-hero-image-4x5 .hero-split .eyebrow{color:var(--accent-ink)}.v-hero-image-4x5 .hero-split .btn{background:var(--primary);color:var(--on-primary)}.v-hero-image-4x5 .hero-split .btn.ghost{background:transparent;color:var(--text);border-color:var(--line)}}`

const COLLECTION = `.v-product-collection-grid-2 .grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:14px 12px;margin:10px 0 24px}
.v-product-collection-dense-grid .grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;margin:8px 0 20px}
.v-product-collection-rail-peek .rail{grid-auto-columns:44%;gap:12px;margin:10px -16px 24px;padding:0 16px 8px;scroll-padding-inline:16px}
@media (min-width:600px){.v-product-collection-dense-grid .grid{grid-template-columns:repeat(3,minmax(0,1fr))}.v-product-collection-rail-peek .rail{grid-auto-columns:30%}}
@media (min-width:761px){.v-product-collection-grid-2 .grid{grid-template-columns:repeat(4,minmax(0,1fr));gap:24px 20px}.v-product-collection-dense-grid .grid{grid-template-columns:repeat(5,minmax(0,1fr));gap:12px}.v-product-collection-rail-peek .rail{grid-auto-columns:calc((100% - 48px)/4.25);margin-inline:0;padding-inline:0}}`

const CARD = `.v-product-card-compact .card,.v-product-card-editorial .card{border:0;background:transparent;border-radius:0}.v-product-card-compact .card .img,.v-product-card-editorial .card .img{border-radius:var(--radius);overflow:hidden}
.v-product-card-compact .card .body{padding:8px 2px 2px}.v-product-card-compact .card h3,.v-product-card-dense .card h3{font-size:14px;font-weight:500;line-height:1.35;margin:0 0 2px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;font-family:var(--font);letter-spacing:0}
.v-product-card-compact .price{font-size:15px}
.v-product-card-dense .card{border-radius:var(--radius)}.v-product-card-dense .card .body{padding:8px 10px 10px}.v-product-card-dense .card h3{font-size:13.5px}.v-product-card-dense .price{font-size:15px}
.v-product-card-editorial .card .img{aspect-ratio:4/5}.v-product-card-editorial .card .body{padding:10px 2px 4px}.v-product-card-editorial .card h3{font-family:var(--head);font-weight:500;font-size:16px;line-height:1.3;margin:0 0 2px}.v-product-card-editorial .price{font-weight:500;color:var(--muted)}`

const CATEGORIES = `.v-category-grid-chips section:has(>.cats)>h2{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}.v-category-grid-chips section:has(>.cats){margin:6px 0}
.v-category-grid-chips .cats{display:flex;flex-wrap:nowrap;gap:8px;overflow-x:auto;scrollbar-width:none;margin:8px -16px;padding:2px 16px 4px}
.v-category-grid-chips .cat{flex:none;min-height:44px;padding:0 16px;align-items:center;border-radius:999px;background:var(--surface);color:var(--text);border:1px solid var(--line);font-size:14px;font-weight:600;transition:none}.v-category-grid-chips .cat:hover{transform:none;border-color:var(--text)}
.v-category-grid-rail .cats{display:grid;grid-auto-flow:column;grid-auto-columns:42%;gap:10px;overflow-x:auto;scrollbar-width:none;margin:12px -16px;padding:0 16px 6px}
.v-category-grid-rail .cat{min-height:92px;background:var(--surface);color:var(--text);border:1px solid var(--line);font-family:var(--head);font-weight:500;font-size:18px;transition:none}.v-category-grid-rail .cat:hover{transform:none;border-color:var(--text)}
@media (min-width:761px){.v-category-grid-chips .cats{flex-wrap:wrap;margin-inline:0;padding-inline:0}.v-category-grid-rail .cats{grid-auto-flow:row;grid-template-columns:repeat(4,minmax(0,1fr));margin-inline:0;padding-inline:0}}`

const FEATURES = `.v-features-inline .features{display:flex;flex-wrap:wrap;gap:8px 20px;margin:10px 0}.v-features-inline .feature{padding:0;border:0;background:none;display:grid;grid-template-columns:auto 1fr;column-gap:8px;align-items:baseline}
.v-features-inline .feature .ico{font-size:16px;margin:0;grid-row:span 2}.v-features-inline .feature h3{font-size:14px;margin:0;font-family:var(--font);font-weight:600;letter-spacing:0}.v-features-inline .feature p{font-size:13px}
.v-features-list .features{display:block;border-top:1px solid var(--line);margin:12px 0}.v-features-list .feature{border:0;border-bottom:1px solid var(--line);border-radius:0;background:none;padding:14px 0;display:grid;grid-template-columns:30px 1fr;column-gap:10px}
.v-features-list .feature .ico{grid-row:span 2;margin:0;font-size:20px}.v-features-list .feature h3{font-size:16px}`

export const VARIANT_CSS = [TSV, ANNOUNCEMENT, HEADER, HERO, COLLECTION, CARD, CATEGORIES, FEATURES].join("\n")
