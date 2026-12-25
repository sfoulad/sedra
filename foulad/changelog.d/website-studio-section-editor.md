website studio: visual section editor

- New capability `website.editor.apply` (MCP `website_editor_apply`, manager, `storefront:write`): structured edits of the website DRAFT (add, remove, move, duplicate, hide, update fields, menus, footer, restore for undo), with a required `if_revision`. Legal notices (policy links, policy pages, notice sections) cannot be removed or hidden through it (`essential_element`). Nothing is published.
- Draft saves are now compare-and-swap, on every path that uses `updateDraft` (Sedra app, assistants, templates) and `media.replace_in_draft`: two saves from one revision no longer overwrite each other, and a save without `if_revision` is merged again on the newer draft. No request or response field changes.
- `website.apply_template` without `if_revision` answers `revision_conflict` if the draft changes while the template is being built.
- Website Studio "Sections" panel (`apps/mcp-gateway/widget/website-studio/panels/sections.js`).
