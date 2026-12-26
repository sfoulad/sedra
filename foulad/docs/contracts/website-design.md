# Website Studio design controls (additive)

Two Website Studio capabilities and two editor operations, built on `website.editor.apply`'s validation and save path. Nothing here publishes: publish, rollback and schedule stay approvals a person gives. Like `website.editor.apply`, both capabilities need Website Studio to be on for the business (`website_studio_disabled` otherwise).

| Capability | MCP tool | Class | Approval | Data exposure |
| --- | --- | --- | --- | --- |
| `website.design.apply` | `website_design_apply` | write, `storefront:write`, manager, dry_run | direct (draft only) | the business's own draft branding; returns previous values and advisory findings |
| `website.contrast_check` | `website_contrast_check` | read, `storefront:read`, viewer | none | the business's own draft colours and ratios |

## website.design.apply

Input: `if_revision` (required; stale is 409 `revision_conflict` with `current_revision`) and approved tokens only: `palette`, `preset` (retail, cafe, beauty, services, fashion), `colors` (`primary`, `secondary` = accent, `background`, `surface`, `text`, `muted`, each `#RRGGBB`), `font_latin`, `font_arabic`, `heading_font`, `type_scale`, `button_style`, `radius` (integer px step), `spacing`, `motion`, `appearance`, `art`, `header`, `gradient`. The closed catalogue is `website.schema` part `design`; its fonts and animations are the same lists as `website.schema` `fonts` and `animations`.

A font, radius step, gradient angle, palette or preset outside the catalogue is `400 invalid_input`, `details.issues[].code: token_not_approved`. Any other field (CSS, URLs, unknown keys) fails the strict input schema. The merged branding then goes through the same validation as every draft edit (`website.update_draft` rules, including the content rules in `website-content.ts`) and the same compare-and-swap save. Result: `draft_revision`, `tokens_changed`, `previous` (the values before, for undo through `website.editor.apply` `restore` if the caller wants), `warnings`, `accessibility`.

## website.contrast_check

Input (all optional, applied on top of the draft): `colors`, `type_scale`, `spacing`, `motion`. Result: `{ standard: "WCAG 2.2 AA", advisory: true, passed, failing, findings[], based_on_revision, proposed }`. A finding is `{ id, check, wcag, severity, passed, pointer, message, ratio?, required?, foreground?, background? }`; ratios are exact to two decimals.

Checks: text, secondary text and links (the text colour) on background and surface, 4.5:1 (1.4.3); button label on primary and accent, 4.5:1; primary and accent against the background, 3:1 (1.4.11, warning); body font size of the type scale, at least 14 px (1.4.4); smallest section gap of the spacing token, at least 24 px with a 44 px hit area (2.5.8); reduced motion (informational: animations are CSS only and are off for visitors who prefer reduced motion).

The findings are advisory. The write-time floor is unchanged: the website content rules refuse text that cannot be read at all (below 3:1). Raising it to 4.5:1 for every write is an owner decision, not part of this change.

## Editor operations (added to `website.editor.apply`)

- `set_announcement { text }`: `{ en, ar }` or `null` to clear. The key `announcement` is now one of the keys an edit can change and `restore` accepts it.
- `set_style { id, style }`: merges `background`, `align`, `spacing`, `width`, `animation` into the section's `style`; `null` clears a key; the section schema judges the values.

`website.schema` part `editor` lists every operation.
