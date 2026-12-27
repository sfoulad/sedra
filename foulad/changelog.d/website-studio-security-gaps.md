- Website Studio security review fixes (WS-01..WS-09, risk R3). One validator for every client: the app draft route
  (`POST website/draft`) now validates every write whatever `assisted_by` says (content scan, library-only images, own
  products/categories/services, links, approved fonts); people keep their profile keys, external https/mailto links and the
  business-profile tokens (`{{trading_name}}` ...), and a section whose module is off stays a warning on that route. A
  `website.publish` / `website.republish` approval is bound to the draft revision, SHA-256 and theme (or published version)
  the approver saw (additive input fields filled by the server); editing the draft expires the pending approval and execution
  refuses a changed draft (`snapshot_changed`). `media.replace_in_draft` changes only image fields that equal `from_url`
  (never links or, for AI clients, the logo/favicon), accepts `if_revision` and goes through the validator. `website.apply_template`
  validates its output and the carried-forward draft; `if_revision` is optional and, when sent, must match the draft. Terms and
  privacy links are part of every draft and every publish, rollback, republish and scheduled publish; the storefront renders them
  even from an older configuration, and a redesign cannot drop a refund/returns link the live site shows. Publish, rollback,
  republish and schedule re-check content safety, links, fonts and library-only images (images already live are kept).
  Fonts are a closed list. On top of #518's single content validator (`website-content.ts`) this adds the closed profile-token list (no tokens for AI; `{{unknown}}` is refused), the approved fonts, mandatory terms and privacy links and `if_revision` on `media.replace_in_draft`; every publish/schedule/rollback refusal uses `details.reason = draft_validation_failed`. Upload links are spent once in the shared store (Redis) and need a still-active team member.
  An AI client can only propose `website.discard_draft` and `website.schedule.cancel`. Gaps reported, not built: consent/cookie
  UI and a merchant refund/returns page (product decisions).
  Existing website content stays editable: only content a write adds or changes is checked, resent stored content passes unchanged (a resent reference that no longer resolves is a warning), the footer limit applies to writes that add links, a person can deliberately remove a published shipping or legal page with `confirm_legal_removal`, and discard, schedule-cancel and republish approvals are bound to the state they were created for.
