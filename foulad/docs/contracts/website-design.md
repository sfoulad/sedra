# Website design tokens and accessibility (Website Studio, Core half)

Additive (2026-12-25). `website.schema` part `design` returns the closed catalogue; `website.design.apply` changes the draft with it; `website.contrast_check` reports the findings.

## Catalogue (approved tokens only)

Colours `primary`, `accent` (`secondary` is accepted as an alias of `accent`), `background`, `surface`, `text`, `muted` as `#RRGGBB`; brand palettes (`ocean`, `forest`, `sand`, `rose`, `midnight`) and the industry presets
(`retail`, `cafe`, `beauty`, `services`, `fashion`, also as `preset_<id>` palettes); fonts (Latin, Arabic and heading lists, the same lists as `website.schema` `fonts`); `type_scale` (`compact`, `comfortable`, `large` = 15.04, 16, 17.92 px body text as the
storefront renders them); `button_style`; `radius` steps 0, 2, 4, 6, 8, 10, 12, 14, 16, 20, 24, 28, 32 px; `spacing` (`compact`, `comfortable`, `spacious`; smallest section gap 28, 44, 60 px); `motion`; `header` (`style`, `sticky`, `centered`);
`appearance`; `art`; `gradient` (two colours, angle in 45-degree steps); section animations `none`, `fade`, `rise`, `zoom`, `slide`, `stagger` (CSS only; every animation is off for visitors who prefer reduced motion). There is no field for CSS, scripts, font files or URLs.

Enforcement: `website.design.apply` accepts only catalogue values (palette, preset, radius step, artwork, gradient angle, fonts, animations) and refuses anything else with `token_not_approved`. In addition, the one validator (`validateDraft`) refuses a font that CHANGES to a family outside the list for every write that goes through it (an unchanged legacy value is never re-judged). `website.update_draft` and `website.validate_draft` keep their published schema: any `<n>px` radius and any gradient angle stay accepted there.

Known gap (not fixed here, tracked as WS-01, WS-04 and WS-06 on `fix/website-studio-security-gaps`): the app `POST website/draft` route without an AI `assisted_by`, `website.apply_template` and `media.replace_in_draft` do not call the validator yet, so the font rule and the legal-page rule are not enforced on those entry points at write time. The publish safeguards (legal pages, newly failing contrast) still apply at publish, rollback, republish and scheduled publish.

## Accessibility findings (WCAG 2.2 AA)

`website.contrast_check { colors?, type_scale?, spacing?, motion? }` (proposed values are applied on top of the draft) returns `{ passed, blocking, findings[], mandatory, based_on_revision }`. A finding is
`{ id, check, wcag, severity, passed, pointer, message, ratio?, required?, foreground?, background? }`:

| id | check | rule |
| --- | --- | --- |
| `text_on_background`, `text_on_surface`, `link_on_background` (links use the text colour), `muted_on_background`, `muted_on_surface` | contrast, 1.4.3 | at least 4.5:1, severity `error` |
| `button_label_on_primary`, `button_label_on_accent` | contrast, 1.4.3 | the better of white or near-black label reaches 4.5:1 |
| `primary_on_background`, `accent_on_background` | non-text contrast, 1.4.11 | at least 3:1, severity `warning` |
| `min_font_size` | 1.4.4 | body text at least 14 px for the chosen `type_scale` |
| `tap_target` | 2.5.8 | controls keep a 44 px hit area; the smallest section gap of the `spacing` token is at least 24 px |
| `reduced_motion` | 2.3.3 | informational: animations are CSS only and off under `prefers-reduced-motion` |

Failed `error` findings are validation errors (`contrast_insufficient`, `accessibility_failed`, `details.issues[]` with the exact ratio in the message) for `website.design.apply`, `website.edit`, undo, redo and discard whenever colours change, and on publish
when the publish would introduce a failure the published website did not already have. `website.update_draft` keeps its existing rule (an error for assistants, a warning for people) and also refuses unapproved tokens.
