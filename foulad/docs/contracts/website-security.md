# Website security rules (Core)

Result of the independent Website Studio security review (2026-12-25). These rules apply to EVERY way of changing or publishing
a website: the app routes, the capability pipeline (REST, Agent API, MCP), templates, media replacement, rollback, republish and
scheduled publish. Tests: `integration-tests/http/website-studio-security.spec.ts`, `__tests__/website-guard.unit.spec.ts`,
storefront `test/appearance-nav-stock.test.mjs` (they run in the existing `foulad-ci` backend and storefront jobs).

## One validator (WS-01)
- `POST website/draft` always runs `validateDraft`; `assisted_by` is a recorded label and never changes how strictly content is checked.
  `on_device` and `cloud` additionally get the AI rules (key allowlist, profile-owned keys, AI links, contrast errors). API clients
  are always AI (`effectiveAssistedBy`).
- For everyone: content scan (HTML, script, CSS, template syntax, bidi, forbidden keys, size), images only from the business's media
  library (or already on the site), only the business's own products, categories and services, no `//host` or backslash links,
  fonts from the approved list.
- Allowances for people (not AI): `{{trading_name}}` and the other business-profile tokens (closed list `PROFILE_TOKENS`), external
  https, `mailto:` and `tel:` links, contact and social keys. On the app route a section whose module is off is a warning (publish
  refuses it), as before.

## Publish approvals are bound (WS-02)
`website.publish` input has optional `if_revision`, `if_content_sha256`, `if_theme_id`; `website.republish` has `if_published_version`.
The server stores them with the approval when it is proposed (a stale value is refused with `revision_conflict`). Editing the draft
expires the pending approval; executing an approval whose draft changed fails with 409 `snapshot_changed` (approve a new request);
an approval stored without a binding fails with `approval_not_bound`. The owner's own `POST website/publish` accepts `if_revision`.

## Everything that goes live is re-checked (WS-05, WS-07)
`publish()` (used by publish, rollback, scheduled publish) and `republish()` run `assertPublishSafeguards`: content scan of the whole
configuration, links, fonts, library-only images (images already published are kept), legal continuity. Failure: 409
`publish_safeguards_failed` with the issues. Rollback checks the old version before it overwrites the draft.

## Mandatory legal notices (WS-05)
Always linked in the footer: `https://sedra.one/terms` and `https://sedra.one/privacy` (added to every draft write and at publish;
rendered by the storefront even when absent). A footer link of kind refund/returns, terms, privacy or shipping that the live
website shows cannot be removed by a later version. Product gaps (owner decision needed): no merchant refund/returns page or
policy field exists, and there is no cookie or consent UI (storefront runs no JavaScript; consent text exists only at sign-in and checkout).

## Other
- `media.replace_in_draft`: exact match on image fields only; AI clients cannot touch `logo_url` / `favicon_url`; optional `if_revision`.
- `website.apply_template`: output validated like any draft; carried-forward content re-checked; AI clients need `if_revision` to replace.
- Upload links: single use in the shared store (production refuses without it); the issuer must still be an operator or above.
- `website.discard_draft` and `website.schedule.cancel`: AI clients only create an approval (the draft has no history).
