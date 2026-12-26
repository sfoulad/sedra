website: before and after for the draft, undo one change at a time

- `website.diff` (additive): `changes` (one entry per change with id, area, kind, page, section id, before, after,
  `can_discard` and a plain-language summary in English and Arabic) and `compared_version`; optional inputs
  `against_version`, `include_config` and `if_revision` (409 `revision_conflict` when the draft moved on).
- `website.discard_draft` (additive): optional `change_id` (with `if_revision`) undoes one change in the draft only;
  `if_revision` alone guards the full discard. Reasons: `revision_required`, `change_not_found`, `discard_conflict`.
- App API: `GET website/diff` accepts the three inputs as query parameters; `POST website/draft/discard` accepts
  `change_id` and `if_revision`.
- `website.publish` and `POST website/publish` (additive): optional `if_revision` binds the request, and its approval,
  to the compared draft.
- `draft_revision` now covers the theme as well as the configuration: a theme switch is a new revision. Pending
  scheduled publishes stay valid. A revision read before the release is refused once (read again).
- The new compare output and inputs, `change_id`, and `if_revision` on discard and publish need Website Studio
  (off by default; 403 `website_studio_disabled`). Elsewhere `website.diff` answers as before.
- Draft writes are now compare-and-swap, so simultaneous edits from the app and AI assistants cannot silently
  overwrite each other.
