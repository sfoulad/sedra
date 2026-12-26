- Website design controls for assistants and Website Studio: `website.design.get` and `website.design.update` (approved
  palettes, industry presets, fonts and tokens only; draft only; `if_revision` required). AI-assisted website changes are
  now also refused for an unapproved font (`unapproved_font`) or a button colour or appearance that would not stand out
  from its background (`control_not_visible`, 3:1), or text unreadable on the page or on cards, light or dark
  (`contrast_insufficient`). The design tool refuses these for everyone; other edits by people get warnings.
- Off by default with the rest of Website Studio (`WEBSITE_STUDIO_QA_BUSINESSES`, synthetic businesses only).
- For Website Studio businesses only, `website.apply_template` refuses (400 `draft_validation_failed`) a result that would hide buttons or text in the dark appearance.
