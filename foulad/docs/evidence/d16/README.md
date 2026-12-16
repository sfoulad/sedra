# D16 evidence (criteria 3, 4 and 7)

Measured on the local evidence store (`apps/storefront/test/evidence/local-store.mjs`: the real Worker bundle over HTTP, offline fixture backend, 60 products, two categories, EN and AR, no external requests), mobile emulation. Not yet measured on qa-shop or the Foulad Store: that needs the deployed storefront.

- `lighthouse.md` and `lighthouse.json`: Lighthouse 12.8.2, mobile defaults, median of 3 runs, 8 page types x EN/AR (16 pages; "search" is a results page, `/products?q=tea`); accessibility, best practices and SEO are 100 on every page. Performance is D14's.
- `axe.json`: axe-core via @axe-core/playwright 4.10.2 (wcag2a, wcag2aa, wcag21a, wcag21aa, best-practice) on the same 16 pages plus the bare `/search` landing page in both languages (18 pages; it is `noindex` on purpose, so Lighthouse does not score it): 0 violations, 0 console errors, 0 failed requests (the favicon is served).
- `rtl/*.png`: screenshots of the 10 Arabic page types checked by `test/browser/d16-rtl.test.mjs` (the written checklist is in that file).

Reproduce: `CHROME_PATH=<chrome> npm run evidence:axe` and `npm run evidence:lighthouse` in `apps/storefront`.
