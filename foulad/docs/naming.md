# Naming: Sedra (سيدرا)

**Sedra** (Arabic: **سيدرا**, the official spelling, matching the App Store listing "Sedra - سيدرا") is the product and platform name, used everywhere people or AI assistants see
it: the app, the MCP server (`sedra`), the AI consent page, admin pages, storefront
footers, invitations, push messages, the API title, the GitHub repository
(`sfoulad/sedra`, a fork of `medusajs/medusa`) and the Railway project (`Sedra`,
service `sedra-backend`).

Businesses on Sedra keep their own names (Foulad Store, Midad Store, Foulad Market).
Noqat and Arab Backup are real Foulad businesses that are not migrating to Sedra and are not test businesses
(owner decision 2026-11-30). Foulad ATM remains a Foulad product that integrates with Sedra.

## Internal identifiers that intentionally keep the old name

| Identifier | Why it stays |
| --- | --- |
| Database tables and modules `foulad_*`, code paths `foulad/…`, routes `/foulad/...` | Renaming means data migrations and breaking API paths for no user benefit; invisible to users |
| Legacy credentials `fos_ai_…`, `fos_int_…`, `fos_dev_…` and invite codes `FOS-…` | Already issued; still accepted. **New** ones are `sdr_ai_…`, `sdr_int_…`, `sdr_dev_…`, `SDR-XXXX-XXXX` |
| App session token issuer/audience, backup file signature `FOSB1` | Changing them would invalidate sessions and old backups |
| Legacy URLs `foulad-os-backend-production.up.railway.app`, `*.sameh-0d2.workers.dev` | Still served as fallbacks; official addresses are `api.sedra.one`, `mcp.sedra.one`, `media.sedra.one`, `foulad/midad/market.sedra.one` |

The name and the logo are inspired by the sidr tree (السدر / سدرة), but the brand is always written **سيدرا** in Arabic.

The old Arabic spelling is blocked by `tools/guard/brand-name.test.mjs` (run in CI): it fails if it appears in any tracked file under `foulad/` except this page.
