# Website security rules (Core)

Result of the independent Website Studio security review (2026-12-25). These rules apply to EVERY way of changing or publishing
a website: the app routes, the capability pipeline (REST, Agent API, MCP), templates, media replacement, rollback, republish and
scheduled publish. Tests: `integration-tests/http/website-studio-security.spec.ts`, `__tests__/website-guard.unit.spec.ts`, `__tests__/website-content.unit.spec.ts`,
storefront `test/appearance-nav-stock.test.mjs` (they run in the existing `foulad-ci` backend and storefront jobs).

## One validator (WS-01)
The rule set is `website-content.ts` (PR #518); this review adds only the deltas below (closed token list, closed font list, mandatory
terms and privacy links, approval binding) to it. There is no second validator.
- `POST website/draft` always runs `validateDraft`; `assisted_by` is a recorded label and never changes how strictly content is checked.
  `on_device` and `cloud` additionally get the AI rules (key allowlist, profile-owned keys, AI links, contrast errors). API clients
  are always AI (`effectiveAssistedBy`).
- For everyone: content scan (HTML, script, CSS, template syntax, bidi, forbidden keys, size), images only from the business's media
  library (or already on the site), only the business's own products, categories and services, no `//host` or backslash links,
  fonts from the approved list.
- Allowances for people (not AI): `{{trading_name}}` and the other business-profile tokens (closed list `PROFILE_TOKENS`; `{{unknown}}` or `{{ constructor }}` stay refused for everyone, and AI clients may not write any token), external
  https, `mailto:` and `tel:` links, contact and social keys. On the app route a section whose module is off is a warning (publish
  refuses it), as before.

## Publish approvals are bound (WS-02)
`website.publish` input has optional `if_revision`, `if_content_sha256`, `if_theme_id`; `website.republish` has `if_published_version`.
The server stores them with the approval when it is proposed (a stale value is refused with `revision_conflict`). Editing the draft
expires the pending approval; executing an approval whose draft changed fails with 409 `snapshot_changed` (approve a new request);
an approval stored without a binding fails with `approval_not_bound`. The owner's own `POST website/publish` accepts `if_revision`.

## Everything that goes live is re-checked (WS-05, WS-07)
`publish()` (used by publish, rollback, scheduled publish) and `republish()` run `assertPublishSafeguards`: the whole-configuration
content scan, links, fonts, library-only images (images already published are kept), readable colours and legal notices, all from
`website-content.ts`. Failure: 409 `conflict`, `details.reason = draft_validation_failed`, `details.issues` and `details.problems`
(the same shape on every website refusal; draft writes answer 400 `invalid_input`). Rollback checks the old version before it overwrites the draft.

## Mandatory legal notices (WS-05)
Always linked in the footer: `https://sedra.one/terms` and `https://sedra.one/privacy` (added to every draft write and at publish;
rendered by the storefront even when absent). A footer link or readable page of kind terms, privacy, refund/returns, shipping or cookies/warranty/legal that the live
website shows cannot be removed, hidden or emptied by a later version (`protected_content`, #518); a full footer is refused with
`mandatory_footer_full`. Product gaps (owner decision needed): no merchant refund/returns page or
policy field exists, and there is no cookie or consent UI (storefront runs no JavaScript; consent text exists only at sign-in and checkout).

## Other
- `media.replace_in_draft` (manager role, #518): exact match on image fields only; AI clients cannot touch `logo_url` / `favicon_url`; optional `if_revision` (compare-and-swap, `revision_conflict`).
- `website.apply_template`: output validated like any draft; carried-forward content re-checked; `if_revision` is optional and, when sent, must match the draft.
- Upload links: single use in the shared store (production refuses without it); the issuer must still be an operator or above.
- `website.discard_draft` and `website.schedule.cancel`: AI clients only create an approval (the draft has no history).

## Existing content stays editable
Only what a write adds or changes is checked against the current content rules; text, links and references that are byte-identical to
what the draft or the published site already holds pass unchanged, and the 64 KB size limit counts only what a write adds or changes.
A reference that is merely sent again and no longer resolves is returned as a warning (`validation_warnings`, code
`unknown_reference`) and does not block saving. New content and everything an assistant writes stay under the full rules.
The footer limit applies to a write that makes the footer longer or adds a link. A person can remove a published shipping or
cookies/warranty/legal page with `confirm_legal_removal: true` on `POST .../website/draft` (not for assistants; terms, privacy and
refund notices stay protected); the confirmation is kept with the draft so that publishing it is accepted.
Approvals for `website.discard_draft` and `website.schedule.cancel` carry `if_revision` (filled in by the server) and `website.republish`
carries `if_published_version`; an approval that is unbound is refused (`approval_not_bound`) and one whose state has moved is refused with 409 `snapshot_changed`.
