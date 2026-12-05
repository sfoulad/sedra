/**
 * The Sedra default theme's design layer (theme id "sedra", body class `ds-sedra`). Added after BASE_CSS and the
 * variant CSS, and only for this theme, so every other theme renders exactly as before.
 *
 * Design language (adopted from shadcn/ui, written as plain CSS because the storefront ships no client JavaScript and
 * no framework): neutral tokens, a radius scale derived from one `--radius`, hairline borders, restrained shadows,
 * an Inter-style type scale with tight display tracking, visible focus rings, and button, input, card and sheet
 * patterns. Colours come from the merchant's tokens (contrast is enforced in views.tsx), nothing here is a raw colour
 * except shadow alpha. Mobile first; `min-width` rules adapt to tablet and desktop. Logical properties throughout, so
 * Arabic (RTL) mirrors without a second stylesheet; Arabic is never letter-spaced.
 *
 * Motion: one entrance on the home hero, plus press feedback on controls the shopper touches. All of it is off under
 * `prefers-reduced-motion` and when the merchant sets motion "none".
 */

/** The sticky header has several state classes in BASE_CSS; every one of them must give way to the Sedra header. */
const H = "header.site,.ds-sedra header.site.sticky,.ds-sedra header.site.hdr-light,.ds-sedra header.site.hdr-light.sticky,.ds-sedra header.site.hdr-transparent"
const hdr = (rule: string) => H.split(",").map((s, i) => (i === 0 ? `.ds-sedra ${s}` : s)).join(",") + `{${rule}}`

const TOKENS = `.ds-sedra{--r-sm:max(calc(var(--radius) - 4px),2px);--r-md:max(calc(var(--radius) - 2px),3px);--r-lg:var(--radius);--r-xl:calc(var(--radius) + 4px);--r-2xl:calc(var(--radius) + 10px);
--shadow-xs:0 1px 2px rgb(0 0 0/.05);--shadow-sm:0 1px 3px rgb(0 0 0/.08),0 1px 2px -1px rgb(0 0 0/.06);--shadow-lg:0 10px 30px -8px rgb(0 0 0/.18);
--field:color-mix(in srgb,var(--text) 20%,transparent);--hairline:color-mix(in srgb,var(--text) 9%,transparent);--wash:color-mix(in srgb,var(--text) 4%,var(--bg));
--space-section:clamp(44px,7.5vw,80px);--ease:cubic-bezier(.2,.7,.2,1);--track:-.03em;--lh-body:1.6;
--art-1:var(--accent);--art-2:color-mix(in srgb,var(--accent) 36%,var(--bg));--art-3:color-mix(in srgb,var(--accent) 11%,var(--bg));--art-paper:var(--bg);--art-ink:var(--text);--art-panel:color-mix(in srgb,var(--accent) 5%,var(--surface))}
.ds-sedra.ds-sp-compact{--space-section:clamp(28px,5vw,48px)}.ds-sedra.ds-sp-spacious{--space-section:clamp(60px,10vw,112px)}
[dir=rtl] .ds-sedra,.ds-sedra:lang(ar){--track:0;--lh-body:1.8}`

const BASE = `.ds-sedra{font-family:var(--font);font-size:calc(16px*var(--scale));line-height:var(--lh-body);-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;font-feature-settings:"cv11","ss03"}
.ds-sedra h1,.ds-sedra h2,.ds-sedra h3{font-family:var(--head);font-weight:600;letter-spacing:var(--track);line-height:1.15}
[dir=rtl] .ds-sedra h1,[dir=rtl] .ds-sedra h2,[dir=rtl] .ds-sedra h3{line-height:1.4}
.ds-sedra main{padding-bottom:8px}
.ds-sedra :focus-visible{outline:2px solid var(--text);outline-offset:2px;box-shadow:0 0 0 5px var(--bg)}
.ds-sedra ::selection{background:color-mix(in srgb,var(--accent) 24%,transparent)}
.ds-sedra .muted{color:var(--muted)}
.ds-sedra .block{margin:var(--space-section) 0}.ds-sedra .sec.sp-compact{margin:calc(var(--space-section)*.55) 0}.ds-sedra .sec.sp-spacious{margin:calc(var(--space-section)*1.4) 0}`

const CONTROLS = `.ds-sedra .btn{min-height:44px;padding:0 20px;border-radius:var(--btn-radius);font-size:15px;font-weight:500;letter-spacing:0;line-height:1;box-shadow:var(--shadow-xs);transition:background-color .15s,border-color .15s,transform .12s var(--ease),box-shadow .15s}
.ds-sedra .btn:hover{filter:none;background:color-mix(in srgb,var(--primary) 88%,var(--bg))}.ds-sedra .btn:active{transform:scale(.98)}
.ds-sedra .btn.ghost{background:var(--bg);color:var(--text);border:1px solid var(--field)}.ds-sedra .btn.ghost:hover{background:var(--surface)}
.ds-sedra .btn:disabled{opacity:.5}
.ds-sedra input:not([type=checkbox]):not([type=radio]):not([type=hidden]),.ds-sedra select,.ds-sedra textarea{min-height:44px;padding:0 14px;border:1px solid var(--field);border-radius:var(--r-md);background:var(--bg);color:var(--text);font-size:16px;box-shadow:var(--shadow-xs);transition:border-color .15s,box-shadow .15s}
.ds-sedra textarea{padding:10px 14px}
.ds-sedra input::placeholder{color:var(--muted);opacity:.85}
.ds-sedra input:focus-visible,.ds-sedra select:focus-visible,.ds-sedra textarea:focus-visible{outline:2px solid var(--text);outline-offset:1px;box-shadow:0 0 0 4px color-mix(in srgb,var(--text) 10%,transparent)}
.ds-sedra label{font-size:14px;font-weight:500}
.ds-sedra .chip{padding:0 14px;min-height:40px;display:inline-flex;align-items:center;border:1px solid var(--field);border-radius:999px;font-size:14px;font-weight:500;background:var(--bg);text-decoration:none;transition:background-color .15s,border-color .15s}
.ds-sedra .chip:hover{background:var(--surface)}.ds-sedra .chip.on{background:var(--primary);color:var(--on-primary);border-color:var(--primary)}
.ds-sedra .chips{margin-block:18px}
.ds-sedra .alert{border-radius:var(--r-lg);font-size:15px}.ds-sedra .alert.info{background:var(--wash);border-color:var(--hairline)}`

const HEADER = `${hdr("background:color-mix(in srgb,var(--bg) 84%,transparent);color:var(--text);border-bottom:1px solid var(--hairline);-webkit-backdrop-filter:saturate(1.8) blur(18px);backdrop-filter:saturate(1.8) blur(18px)")}
.ds-sedra header.site .wrap.hdr{min-height:60px;gap:4px}
.ds-sedra .logo{font-size:18px;font-weight:600;letter-spacing:var(--track);text-decoration:none}
.ds-sedra header.site .logo{font-size:18px}
.ds-sedra .hdr .nav{margin-inline-start:28px;display:flex;gap:4px}.ds-sedra .hdr .nav a{margin:0;padding:0 12px;min-height:44px;display:inline-flex;align-items:center;font-size:14px;font-weight:500;color:var(--muted);transition:color .15s;text-decoration:none;border-radius:var(--r-md)}.ds-sedra .hdr .nav a:hover{color:var(--text);text-decoration:none;background:var(--wash)}
.ds-sedra .hdr details.dd>summary{margin:0;padding:0 12px;font-size:14px;font-weight:500;color:var(--muted);border-radius:var(--r-md);transition:color .15s}.ds-sedra .hdr details.dd>summary:hover,.ds-sedra .hdr details.dd[open]>summary{color:var(--text);background:var(--wash)}
.ds-sedra .hdr .dd-panel{border-color:var(--hairline);border-radius:var(--r-lg);box-shadow:var(--shadow-lg)}.ds-sedra .hdr .nav .dd-panel a{padding:0 12px;color:var(--text)}.ds-sedra .hdr .nav .dd-panel a.d1,.ds-sedra .hdr .nav .dd-panel a.d2{padding-inline-start:28px;color:var(--muted)}
.ds-sedra .hdr form.search{max-width:240px}.ds-sedra .hdr .search input:not([type=checkbox]):not([type=radio]):not([type=hidden]){border:0;background:var(--wash);border-radius:999px;padding-inline:18px;box-shadow:none;min-height:40px;font-size:14px}
.ds-sedra .icon{border-radius:999px;color:var(--text)}.ds-sedra a.icon:hover,.ds-sedra summary.icon:hover{background:var(--wash)}.ds-sedra .icon .lang{font-size:13px;font-weight:600}
.ds-sedra .badge{background:var(--primary);color:var(--on-primary);box-shadow:0 0 0 2px var(--bg)}
.ds-sedra .bar{background:var(--wash);color:var(--text);border-bottom:1px solid var(--hairline);font-size:13px;font-weight:500;padding:8px 16px;letter-spacing:0}.ds-sedra .bar.preview{background:#7a5b00;color:#fff}
html:has(> body.ds-sedra > .bar:not(.preview)){background:color-mix(in srgb,var(--text) 4%,var(--bg))}
/* Phone menu: a side drawer from the start edge (right in Arabic) over a dimmed page; no script. The open summary becomes the full-screen backdrop (tap outside closes) and its X sits above the drawer. */
.ds-sedra header.site:has(> .hdr > .menu[open]){z-index:100;-webkit-backdrop-filter:none!important;backdrop-filter:none!important;background:var(--bg)!important}
html:has(body.ds-sedra .menu[open]){overflow:hidden}
.ds-sedra .menu[open]>summary::before{content:"";position:fixed;inset:0;z-index:59;background:rgb(0 0 0/.38);cursor:default;animation:ds-fade .2s ease both}
.ds-sedra .menu[open]>summary .x{display:block;position:fixed;z-index:61;top:calc(env(safe-area-inset-top) + 8px);inset-inline-start:calc(env(safe-area-inset-left) + 8px);box-sizing:content-box;padding:11px;border-radius:999px;color:var(--text)}
.ds-sedra .menu[open]>summary>svg:first-child{visibility:hidden}
.ds-sedra .menu-panel{position:fixed;top:0;bottom:0;inset-inline-start:0;inset-inline-end:auto;z-index:60;width:min(86vw,340px);height:100vh;height:100dvh;max-height:none;box-sizing:border-box;margin:0;padding:calc(env(safe-area-inset-top) + 4px) 20px calc(env(safe-area-inset-bottom) + 24px);padding-inline-start:calc(env(safe-area-inset-left) + 20px);background:var(--bg);border:0;border-inline-end:1px solid var(--hairline);box-shadow:var(--shadow-lg);overflow-y:auto;overscroll-behavior:contain;animation:ds-drawer .28s var(--ease) both}
[dir=rtl] .ds-sedra .menu-panel{animation-name:ds-drawer-rtl}
.ds-sedra .menu-title{display:flex;align-items:center;min-height:60px;padding-inline-start:44px;margin-bottom:4px;font-size:17px;font-weight:600;border-bottom:1px solid var(--hairline)}
.ds-sedra .menu-panel a{min-height:52px;font-size:17px;font-weight:500;border-bottom:1px solid var(--hairline)}
@keyframes ds-drawer{from{transform:translateX(-100%)}to{transform:none}}@keyframes ds-drawer-rtl{from{transform:translateX(100%)}to{transform:none}}@keyframes ds-fade{from{opacity:0}to{opacity:1}}
.ds-sedra .tabbar{background:color-mix(in srgb,var(--bg) 86%,transparent);-webkit-backdrop-filter:saturate(1.8) blur(18px);backdrop-filter:saturate(1.8) blur(18px);border-top:1px solid var(--hairline)}
.ds-sedra{padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right)}.ds-sedra .tabbar{padding-left:env(safe-area-inset-left);padding-right:env(safe-area-inset-right)}
.ds-sedra .tabbar a{font-size:11px;font-weight:500;gap:3px;transition:color .15s}.ds-sedra .tabbar a.on{color:var(--text);font-weight:600}
@media (max-width:760px){.ds-sedra header.site .wrap.hdr{padding-inline:8px}.ds-sedra header.site .logo{padding-inline:6px}}`

const CARDS = `.ds-sedra .grid{grid-template-columns:repeat(2,minmax(0,1fr));gap:28px 12px;margin:20px 0 var(--space-section)}
.ds-sedra .card{background:transparent;border:0;border-radius:0;box-shadow:none;color:var(--text)}
.ds-sedra .card:hover{border:0}.ds-sedra .card:hover h3{text-decoration:none}
.ds-sedra .card .img{aspect-ratio:4/5;background:var(--surface);border-radius:var(--r-xl);overflow:hidden;position:relative;box-shadow:inset 0 0 0 1px var(--hairline)}
.ds-sedra .card .img img{transition:transform .6s var(--ease)}
.ds-sedra .card .body{padding:12px 2px 0}.ds-sedra .card h3{font-family:var(--font);font-size:14.5px;font-weight:500;letter-spacing:0;line-height:1.4;margin:0 0 3px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.ds-sedra .price{font-weight:500;font-size:14.5px;font-variant-numeric:tabular-nums;color:var(--text)}
.ds-sedra .card.sold .img img{opacity:.5;filter:grayscale(1)}
.ds-sedra .sold-badge{top:10px;inset-inline-start:10px;padding:4px 10px;background:var(--bg);color:var(--text);box-shadow:var(--shadow-sm);font-size:12px;font-weight:500;border-radius:999px}
.ds-sedra .card .img:not(:has(img))::before{content:"";position:absolute;inset:0;margin:auto;width:34%;aspect-ratio:1;background:var(--art-2);-webkit-mask:var(--glyph) center/contain no-repeat;mask:var(--glyph) center/contain no-repeat}
.ds-sedra .rail{grid-auto-columns:44%;gap:12px;margin:20px -16px var(--space-section);padding:0 16px 8px;scroll-padding-inline:16px;scrollbar-width:none}
.ds-sedra .rail::-webkit-scrollbar{display:none}
.ds-sedra .sec-head{align-items:flex-end}.ds-sedra .sec-head h2{font-size:clamp(22px,4.6vw,30px);margin:0}
.ds-sedra .sec-head .more{display:inline-flex;align-items:center;min-height:44px;font-size:14px;font-weight:500;color:var(--muted);text-decoration:none;transition:color .15s}.ds-sedra .sec-head .more:hover{color:var(--text)}
.ds-sedra .sec-head .more::after{content:"";width:6px;height:6px;margin-inline-start:7px;border-top:1.5px solid currentColor;border-inline-end:1.5px solid currentColor;transform:rotate(45deg)}[dir=rtl] .ds-sedra .sec-head .more::after{transform:rotate(-45deg)}
@media (hover:hover){.ds-sedra .card:hover .img img{transform:scale(1.03)}}
.ds-sedra .card:active .img{transform:scale(.985);transition:transform .12s var(--ease)}
@media (min-width:600px){.ds-sedra .grid{grid-template-columns:repeat(3,minmax(0,1fr));gap:36px 20px}.ds-sedra .rail{grid-auto-columns:30%}}
@media (min-width:900px){.ds-sedra .grid{grid-template-columns:repeat(4,minmax(0,1fr));gap:44px 24px}.ds-sedra .rail{grid-auto-columns:calc((100% - 72px)/4);margin-inline:0;padding-inline:0}}`

const HERO = `.ds-sedra .hero{padding:clamp(24px,6vw,72px) 0 0}.ds-sedra .hero h1{font-size:clamp(34px,8.6vw,64px);font-weight:600;line-height:1.04;letter-spacing:var(--track);margin:0 0 14px;max-width:16ch;text-wrap:balance}
[dir=rtl] .ds-sedra .hero h1{line-height:1.25;max-width:18ch}
.ds-sedra .hero p{font-size:inherit}.ds-sedra .hero .lead{font-size:clamp(16px,2.4vw,20px);color:var(--muted);max-width:42ch;line-height:1.55;margin:0}
.ds-sedra .hero .eyebrow{text-transform:none;letter-spacing:0;font-size:14px;font-weight:500;color:var(--accent-ink);margin:0 0 12px}
.ds-sedra .hero .ctas{margin-top:26px;gap:10px}
.ds-sedra .hero.al-center{text-align:center}.ds-sedra .hero.al-center h1,.ds-sedra .hero.al-center .lead{margin-inline:auto}
.ds-sedra .hero.bg-gradient{padding:clamp(40px,8vw,96px) 20px;background:var(--wash);color:var(--text);border-radius:var(--r-2xl)}
.ds-sedra .hero.bg-gradient h1{font-size:clamp(34px,8.6vw,64px)}
.ds-sedra .hero-split{grid-template-columns:1fr;gap:28px;align-items:center}.ds-sedra .hero-split img{border-radius:var(--r-2xl);aspect-ratio:5/4}
.ds-sedra .hero.with-image{background:linear-gradient(180deg,rgba(0,0,0,.18),rgba(0,0,0,.62)),var(--hero) center/cover;border-radius:var(--r-2xl);padding:clamp(72px,16vw,168px) 22px 28px;color:#fff;min-height:56vh;display:flex;flex-direction:column;justify-content:flex-end}
.ds-sedra .hero.with-image h1,.ds-sedra .hero.with-image .lead,.ds-sedra .hero.with-image .eyebrow{color:#fff}.ds-sedra .hero.with-image .btn{background:#fff;color:#111}.ds-sedra .hero.with-image .btn.ghost{background:transparent;color:#fff;border-color:rgba(255,255,255,.7)}
.ds-sedra .hero-art{display:grid;grid-template-columns:1fr;gap:28px;align-items:center;padding-top:clamp(20px,5vw,56px)}
.ds-sedra .hero-art .hero-text{padding-top:4px}
.ds-sedra .art{border-radius:var(--r-2xl);overflow:hidden;background:var(--art-panel);box-shadow:inset 0 0 0 1px var(--hairline);aspect-ratio:5/4}
.ds-sedra .art-svg{display:block;width:100%;height:100%}
.ds-sedra .art-svg .a1{fill:var(--art-1)}.ds-sedra .art-svg .a2{fill:var(--art-2)}.ds-sedra .art-svg .a3{fill:var(--art-3)}.ds-sedra .art-svg .paper{fill:var(--art-paper)}
.ds-sedra .art-svg .stroke,.ds-sedra .art-svg .line,.ds-sedra .art-svg .paper-line,.ds-sedra .art-svg .floor,.ds-sedra .art-svg .check{fill:none;stroke-linecap:round;stroke-linejoin:round}
.ds-sedra .art-svg .stroke{stroke:var(--art-1);stroke-width:6}.ds-sedra .art-svg .stroke.wide{stroke-width:9}.ds-sedra .art-svg .stroke.light{stroke:var(--art-paper)}
.ds-sedra .art-svg .stroke.steam{stroke:var(--art-2);stroke-width:7}.ds-sedra .art-svg .stroke.rail{stroke:var(--art-2)}
.ds-sedra .art-svg .line{stroke:var(--art-paper);stroke-width:5;opacity:.7}.ds-sedra .art-svg .paper-line{stroke:var(--art-paper);stroke-width:6;opacity:.8}.ds-sedra .art-svg .paper-line.thin{stroke:var(--art-1);stroke-width:3;opacity:.5}
.ds-sedra .art-svg .floor{stroke:var(--art-2);stroke-width:4;opacity:.7}.ds-sedra .art-svg .check{stroke:var(--art-paper);stroke-width:7}
.ds-sedra .art-svg .ring{stroke:var(--art-2);stroke-width:5}
@media (min-width:761px){.ds-sedra .hero-art{grid-template-columns:1.05fr .95fr;gap:clamp(32px,6vw,80px);padding-top:clamp(32px,5vw,64px)}.ds-sedra .hero-split{grid-template-columns:1.05fr .95fr;gap:clamp(32px,6vw,72px)}.ds-sedra .art{aspect-ratio:1}.ds-sedra .hero.with-image{min-height:62vh;padding:clamp(80px,10vw,160px) clamp(28px,5vw,64px) 40px}}
.ds-sedra .hero-photo{display:block;padding-top:clamp(24px,6vw,64px)}.ds-sedra .hero-photo .hero-text{max-width:720px;margin-bottom:clamp(22px,4vw,40px)}
.ds-sedra .photo-frame{position:relative;overflow:hidden;border-radius:var(--r-2xl);background:var(--art-panel);aspect-ratio:4/5;box-shadow:inset 0 0 0 1px var(--hairline)}
.ds-sedra .photo-frame picture,.ds-sedra .photo-frame img{display:block;width:100%;height:100%}.ds-sedra .photo-frame img{object-fit:cover}
@media (min-width:761px){.ds-sedra .photo-frame{aspect-ratio:16/7}}
@keyframes ds-in{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}@keyframes ds-art{from{opacity:0;transform:scale(.97)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:no-preference){body.ds-sedra:not(.motion-none) :is(.hero-art,.hero-photo) .hero-text>*{animation:ds-in .7s var(--ease) both}body.ds-sedra:not(.motion-none) :is(.hero-art,.hero-photo) .hero-text>:nth-child(2){animation-delay:.07s}body.ds-sedra:not(.motion-none) :is(.hero-art,.hero-photo) .hero-text>:nth-child(3){animation-delay:.14s}body.ds-sedra:not(.motion-none) :is(.hero-art,.hero-photo) .hero-text>:nth-child(4){animation-delay:.21s}body.ds-sedra:not(.motion-none) .hero-art .art,body.ds-sedra:not(.motion-none) .hero-photo .photo-frame{animation:ds-art .9s var(--ease) .1s both}}
/* Quick add: a round bag button at the end of the card's price row, expanding to "Add to cart" on wide screens; the confirmation slides up above the tab bar. */
.ds-sedra .card-qa{position:relative;scroll-margin-top:88px}
.ds-sedra .card-qa .qa{position:absolute;bottom:0;inset-inline-end:0;margin:0}.ds-sedra .card-qa .card .body{padding-inline-end:52px}@media (min-width:900px){.ds-sedra .card-qa .card .body{padding-inline-end:0;padding-bottom:52px}}
.ds-sedra .qa-btn{position:relative;z-index:2;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:44px;height:44px;padding:0 12px;border:0;border-radius:999px;background:var(--text);color:var(--bg);box-shadow:0 1px 2px rgb(0 0 0/.08),0 6px 16px -6px rgb(0 0 0/.3);font:inherit;font-size:14px;font-weight:600;text-decoration:none;cursor:pointer;transition:transform .15s var(--ease),background .15s,color .15s}
.ds-sedra .qa-btn:hover{background:color-mix(in srgb,var(--text) 82%,var(--bg))}.ds-sedra .qa-btn:active{transform:scale(.92)}
.ds-sedra .qa-btn:focus-visible{outline:2px solid var(--text);outline-offset:2px}
.ds-sedra .qa-lbl{display:none}@media (min-width:900px){.ds-sedra .qa-lbl{display:inline}.ds-sedra .qa-btn{padding:0 16px 0 12px}}
.ds-sedra .card-qa:target .card .img{box-shadow:inset 0 0 0 2px var(--text)}
.ds-sedra .added-toast{position:fixed;z-index:40;inset-inline:12px;bottom:calc(env(safe-area-inset-bottom) + 76px);display:flex;align-items:center;justify-content:space-between;gap:12px;max-width:480px;margin-inline:auto;padding:12px 12px 12px 16px;border-radius:16px;background:var(--text);color:var(--bg);box-shadow:var(--shadow-lg);font-size:15px;font-weight:500;pointer-events:none}
@media (prefers-reduced-motion:no-preference){.ds-sedra .added-toast{animation:ds-toast 4.5s var(--ease) both}}
.ds-sedra .added-toast span::before{content:"\\2713";display:inline-block;margin-inline-end:8px;font-weight:700}
.ds-sedra .added-toast a{pointer-events:auto;display:inline-flex;align-items:center;min-height:36px;padding:0 14px;border-radius:999px;background:var(--bg);color:var(--text);font-weight:600;text-decoration:none;white-space:nowrap}
@media (min-width:1180px){.ds-sedra .added-toast{bottom:24px}}
@keyframes ds-toast{0%{opacity:0;transform:translateY(16px)}8%{opacity:1;transform:none}85%{opacity:1;transform:none}100%{opacity:0;transform:translateY(16px);visibility:hidden}}
@media (prefers-reduced-motion:reduce){.ds-sedra .menu-panel,.ds-sedra .menu[open]>summary::before{animation:none}}`

const SECTIONS = `.ds-sedra .features{display:grid;grid-template-columns:1fr;gap:0;margin:0;border-top:1px solid var(--hairline);border-bottom:1px solid var(--hairline)}
.ds-sedra .feature{display:grid;grid-template-columns:36px 1fr;column-gap:14px;align-items:start;padding:18px 0;border:0;border-radius:0;background:none;border-bottom:1px solid var(--hairline)}.ds-sedra .feature:last-child{border-bottom:0}
.ds-sedra .feature .ico{grid-row:span 2;margin:0;width:36px;height:36px;border-radius:var(--r-md);background:var(--art-3);color:var(--accent-ink);display:flex;align-items:center;justify-content:center}.ds-sedra .feature .ico svg{width:20px;height:20px}
.ds-sedra .block .feature h2{font-family:var(--font);font-size:15px;font-weight:600;letter-spacing:0;margin:0;line-height:1.4;align-self:center}.ds-sedra .block .feature h2:last-child{grid-row:span 2}.ds-sedra .feature p{grid-column:2;font-size:14px;color:var(--muted);margin:0}
@media (min-width:761px){.ds-sedra .features{grid-template-columns:repeat(auto-fit,minmax(220px,1fr));border-bottom:0}.ds-sedra .feature{border-bottom:0;padding:22px 24px 22px 0;padding-inline:0 24px}}
.ds-sedra .cats{grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;margin:20px 0 0}
.ds-sedra .cat{position:relative;min-height:64px;padding:0 16px;align-items:center;justify-content:space-between;border-radius:var(--r-xl);background:var(--surface);color:var(--text);font-weight:500;font-size:15px;box-shadow:inset 0 0 0 1px var(--hairline);text-decoration:none;transition:background-color .15s,transform .12s var(--ease)}
.ds-sedra .cat:hover{text-decoration:none;background:color-mix(in srgb,var(--text) 6%,var(--surface))}.ds-sedra .cat:active{transform:scale(.98)}
.ds-sedra .cat::after{content:"";flex:none;width:7px;height:7px;margin-inline-start:10px;border-top:1.5px solid var(--muted);border-inline-end:1.5px solid var(--muted);transform:rotate(45deg)}[dir=rtl] .ds-sedra .cat::after{transform:rotate(-45deg)}
.ds-sedra .block h2{font-size:clamp(22px,4.6vw,30px);margin:0 0 6px}
@media (min-width:761px){.ds-sedra .cats{grid-template-columns:repeat(4,minmax(0,1fr));gap:12px}.ds-sedra .cat{min-height:84px;padding:0 20px;font-size:16px}}
.ds-sedra .split{gap:24px}.ds-sedra .split img{border-radius:var(--r-2xl);aspect-ratio:5/4}.ds-sedra .block.text p{color:var(--muted);font-size:17px;line-height:1.7}
.ds-sedra .sec.bg-surface,.ds-sedra .sec.bg-primary,.ds-sedra .sec.bg-accent,.ds-sedra .sec.bg-gradient,.ds-sedra .sec.bg-dark{border-radius:var(--r-2xl);padding:clamp(32px,6vw,64px) clamp(20px,5vw,56px)}
.ds-sedra .sec.bg-surface{background:var(--wash)}.ds-sedra .sec.bg-gradient{background:var(--primary);color:var(--on-primary)}.ds-sedra .sec.bg-gradient .btn{background:var(--on-primary);color:var(--primary)}.ds-sedra .sec.bg-gradient p{color:color-mix(in srgb,currentColor 78%,transparent)}
.ds-sedra .band h2{font-size:clamp(26px,5vw,40px);margin-bottom:10px}.ds-sedra .band p{margin:0 auto 22px;max-width:46ch}
.ds-sedra .faq details{border-bottom:1px solid var(--hairline);padding:4px 0}.ds-sedra .faq summary{font-weight:500;font-size:16px}
.ds-sedra .gallery img,.ds-sedra .banner img{border-radius:var(--r-xl)}
.ds-sedra .banner .photo-frame{aspect-ratio:1}.ds-sedra .banner .photo-frame img{border-radius:0}.ds-sedra .banner>a{display:block;text-decoration:none}
.ds-sedra .banner-text{padding:14px 2px 0}.ds-sedra .banner-text h2{font-size:clamp(20px,3.6vw,26px);margin:0 0 4px}.ds-sedra .banner-text p{margin:0;color:var(--muted);font-size:15px}
@media (min-width:761px){.ds-sedra .banner .photo-frame{aspect-ratio:16/7}}
.ds-sedra .quote{background:var(--wash);border:0;border-radius:var(--r-xl)}
.ds-sedra .services{gap:0;border-top:1px solid var(--hairline)}.ds-sedra .service{padding:16px 0;border:0;border-bottom:1px solid var(--hairline);border-radius:0;background:none}
.ds-sedra .contact h2{font-size:20px}.ds-sedra .contact .plain li{padding:6px 0;color:var(--muted)}.ds-sedra .contact a{color:var(--text);text-decoration-color:var(--field);text-underline-offset:3px}
.ds-sedra .block.cta{text-align:center}`

const PAGES = `.ds-sedra h1{font-size:clamp(28px,6vw,44px)}
.ds-sedra .hero:not(.hero-art):not(.hero-photo):not(.with-image):not(.bg-gradient){padding:clamp(20px,5vw,48px) 0 4px}.ds-sedra .hero:not(.hero-art):not(.hero-photo):not(.with-image):not(.bg-gradient) h1{font-size:clamp(28px,6vw,44px);margin:0 0 6px;max-width:none}.ds-sedra .hero:not(.hero-art):not(.hero-photo):not(.with-image):not(.bg-gradient) p{font-size:15px;color:var(--muted)}
.ds-sedra .pdp{gap:clamp(20px,5vw,64px);padding:12px 0 var(--space-section)}
.ds-sedra .pgallery{border-radius:var(--r-2xl);background:var(--surface);box-shadow:inset 0 0 0 1px var(--hairline)}.ds-sedra .pgallery figure{aspect-ratio:1}.ds-sedra .pgallery img{object-fit:cover}
@media (min-width:761px){.ds-sedra .pgallery figure{border-radius:var(--r-2xl)}}
.ds-sedra .pgallery .noimg{position:relative}.ds-sedra .pgallery .noimg::before{content:"";position:absolute;inset:0;margin:auto;width:22%;aspect-ratio:1;background:var(--art-2);-webkit-mask:var(--glyph) center/contain no-repeat;mask:var(--glyph) center/contain no-repeat}
.ds-sedra .pinfo h1{font-size:clamp(26px,5vw,38px);margin:8px 0 4px}.ds-sedra .crumb{display:inline-flex;align-items:center;min-height:44px;text-decoration:none;font-size:14px;font-weight:500}
.ds-sedra .price.big{font-size:22px;font-weight:600;margin:6px 0 2px}
.ds-sedra .opts span,.ds-sedra .opt-chip{border-radius:var(--r-md);border-color:var(--field)}.ds-sedra .opts input:checked+span,.ds-sedra .opt-chip.on{border-color:var(--text);background:var(--wash)}
.ds-sedra .qty{width:84px;text-align:center}.ds-sedra .stepper{border-color:var(--field);border-radius:var(--r-md);box-shadow:var(--shadow-xs)}
.ds-sedra .buybar .btn{min-height:50px;font-size:16px}.ds-sedra .buy-now{min-height:50px}
.ds-sedra .ship{border-top:1px solid var(--hairline)}.ds-sedra .desc{color:var(--muted);line-height:1.7}.ds-sedra .desc p{margin:0}
.ds-sedra .panel{background:var(--bg);border:1px solid var(--hairline);border-radius:var(--r-xl);box-shadow:var(--shadow-xs);padding:clamp(16px,3vw,24px)}
.ds-sedra table.lines td{border-bottom:1px solid var(--hairline)}.ds-sedra table.lines img{border-radius:var(--r-md);width:64px;height:64px}
.ds-sedra .totals .grand{font-size:17px;border-top-color:var(--hairline)}.ds-sedra .big-cta{min-height:52px;font-size:16px}
.ds-sedra .co-sec{border-color:var(--hairline);border-radius:var(--r-xl);background:var(--bg)}.ds-sedra .co-sec.open{border-color:var(--text);box-shadow:var(--shadow-sm)}
.ds-sedra .seg label,.ds-sedra .opt{border-color:var(--field);border-radius:var(--r-md)}
.ds-sedra .list-nav{border-color:var(--hairline);border-radius:var(--r-xl)}.ds-sedra .list-nav a{border-bottom-color:var(--hairline)}
.ds-sedra .search-page input{border-radius:999px;min-height:52px;box-shadow:var(--shadow-xs)}
.ds-sedra .pager{margin:36px 0}.ds-sedra .related{margin:var(--space-section) 0 104px}.ds-sedra .related h2{font-size:clamp(22px,4.6vw,28px)}
.ds-sedra .state{justify-items:center;text-align:center;padding:clamp(40px,10vw,96px) 0}.ds-sedra .state h1,.ds-sedra .state h2{font-size:clamp(24px,5vw,34px)}.ds-sedra .state p{font-size:16px;max-width:38ch}.ds-sedra .state .row{justify-content:center}
.ds-sedra .state::before{content:"";width:52px;height:52px;margin-bottom:4px;background:var(--art-1);-webkit-mask:var(--glyph) center/contain no-repeat;mask:var(--glyph) center/contain no-repeat}
.ds-sedra .coming-soon h1{font-size:clamp(32px,7vw,52px)}
.ds-sedra footer.site{margin-top:calc(var(--space-section)*.6);border-top:1px solid var(--hairline);padding:20px 0 24px;color:var(--muted);font-size:14px;background:var(--wash)}
.ds-sedra footer.site .foot-col a{color:var(--text);font-weight:500;text-decoration:none}.ds-sedra footer.site .foot-col a:hover{text-decoration:underline}.ds-sedra .foot-col h2{font-family:var(--font);font-size:13px;font-weight:600;letter-spacing:0}.ds-sedra .foot-base{border-top-color:var(--hairline)}
.ds-sedra .footer-site{gap:0;margin-bottom:8px}
.ds-sedra .fc-groups{display:grid}.ds-sedra .fc-acc{border-bottom:1px solid var(--hairline)}
.ds-sedra .fc-acc>summary{list-style:none;display:flex;align-items:center;justify-content:space-between;min-height:52px;color:var(--text);font-size:15px;font-weight:600;cursor:pointer}.ds-sedra .fc-acc>summary::-webkit-details-marker{display:none}
.ds-sedra .fc-acc>summary::after{content:"";flex:none;width:7px;height:7px;border:solid currentColor;border-width:0 1.6px 1.6px 0;transform:rotate(45deg);margin-top:-4px;transition:transform .2s var(--ease)}.ds-sedra .fc-acc[open]>summary::after{transform:rotate(225deg);margin-top:4px}
.ds-sedra .fc-acc ul{list-style:none;margin:-4px 0 12px;padding:0}.ds-sedra footer.site .fc-acc a{display:flex;align-items:center;min-height:40px;color:var(--muted);font-weight:400;font-size:15px;text-decoration:none}.ds-sedra footer.site .fc-acc a:hover{color:var(--text)}
.ds-sedra .fc-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding:18px 0 14px}
.ds-sedra .fc-contact{display:flex;gap:10px;margin:0;padding:0}.ds-sedra footer.site .fc-contact a{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;min-width:44px;border-radius:999px;background:var(--bg);border:1px solid var(--hairline);color:var(--text);transition:background .15s}.ds-sedra footer.site .fc-contact a:hover{background:var(--surface)}
.ds-sedra .fc-social{display:flex;flex-wrap:wrap;gap:4px 16px;margin:0;padding:0}.ds-sedra footer.site .fc-social a{color:var(--text);font-size:14px;font-weight:500;text-decoration:none}
.ds-sedra .fc-legal{color:var(--muted);font-size:12px;line-height:1.5}.ds-sedra footer.site .foot-base{font-size:12px;gap:2px 12px}.ds-sedra footer.site .foot-base .small{font-size:12px}.ds-sedra .fc-legal p{margin:0;font-size:12px}.ds-sedra .fc-legal .verified-badge{margin:6px 0 0}
@media (min-width:760px){.ds-sedra .fc-groups{grid-template-columns:repeat(3,minmax(0,1fr));gap:0 32px;border-top:0}.ds-sedra .fc-acc{border-bottom:0}.ds-sedra .fc-acc>summary{min-height:40px;font-size:13px}
@supports selector(::details-content){.ds-sedra .fc-acc::details-content{content-visibility:visible;display:contents}.ds-sedra .fc-acc>summary{pointer-events:none}.ds-sedra .fc-acc>summary::after{display:none}}}.ds-sedra .foot-col .seller-identity{margin:0 0 2px}.ds-sedra .verified-badge{font-size:13px;margin:0 0 6px}`

/** Glyphs (24 px, one shape each) used as CSS masks: product placeholders and empty states. Original drawings. */
const GLYPHS: Record<string, string> = {
  retail: `<path d='M5 8h14l-1 12H6L5 8Z M9 8V6a3 3 0 0 1 6 0v2' fill='none' stroke='#000' stroke-width='1.8' stroke-linejoin='round' stroke-linecap='round'/>`,
  cafe: `<path d='M5 9h11v6a4 4 0 0 1-4 4H9a4 4 0 0 1-4-4Z M16 10h2a2 2 0 0 1 0 4h-2 M8 3v2 M12 3v2' fill='none' stroke='#000' stroke-width='1.8' stroke-linejoin='round' stroke-linecap='round'/>`,
  beauty: `<path d='M12 3c4 4 6 7 6 10a6 6 0 0 1-12 0c0-3 2-6 6-10Z M9.5 14a2.5 2.5 0 0 0 2.5 2.5' fill='none' stroke='#000' stroke-width='1.8' stroke-linejoin='round' stroke-linecap='round'/>`,
  services: `<path d='M4 7a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z M4 10h16 M8 3v4 M16 3v4 M9 15l2 2 4-4' fill='none' stroke='#000' stroke-width='1.8' stroke-linejoin='round' stroke-linecap='round'/>`,
  fashion: `<path d='M12 6a2 2 0 1 0-2-2 M12 6v2L3.5 14a1.5 1.5 0 0 0 .9 2.7h15.2a1.5 1.5 0 0 0 .9-2.7L12 8' fill='none' stroke='#000' stroke-width='1.8' stroke-linejoin='round' stroke-linecap='round'/>`,
}
const glyphUrl = (k: string) => `url("data:image/svg+xml,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'>${GLYPHS[k]}</svg>`)}")`
const GLYPH_CSS = Object.keys(GLYPHS).map((k) => `.ds-sedra.art-${k}{--glyph:${glyphUrl(k)}}`).join("\n") + `\n.ds-sedra:not([class*=" art-"]){--glyph:${glyphUrl("retail")}}`

export const SEDRA_CSS = [TOKENS, GLYPH_CSS, BASE, CONTROLS, HEADER, CARDS, HERO, SECTIONS, PAGES].join("\n")

/** Body classes of the Sedra theme: the design marker, the spacing token and the artwork set. */
export const SEDRA_BODY_CLASS = (spacing: unknown, art: unknown) =>
  ` ds-sedra${spacing === "compact" || spacing === "spacious" ? ` ds-sp-${spacing}` : ""}${typeof art === "string" && /^[a-z]{3,12}$/.test(art) ? ` art-${art}` : ""}`
