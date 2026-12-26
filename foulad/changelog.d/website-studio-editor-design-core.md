- Website Studio (Core half): new additive capabilities for a visual editor, design customisation and before/after review of the website DRAFT:
  `website.edit` (typed section, navigation, footer and announcement operations, index-based moves), `website.design.apply` (approved design tokens only),
  `website.contrast_check` (WCAG 2.2 AA findings), `website.draft.history`, `website.draft.undo`, `website.draft.redo`, `website.compare`,
  `website.changes.accept`, `website.changes.discard`; `website.schema` gains parts `design` and `editor`. They use the one website validator and the one draft write,
  now a compare-and-swap (two editors with the same `if_revision` can never both win). Fonts outside the approved list are refused on every write through the validator, and `website.design.apply` accepts catalogue values only (`token_not_approved`); legal pages and footer policy links cannot be removed or hidden (`mandatory_component_removed`, `mandatory_component_hidden`),
  also checked on publish, rollback and scheduled publish (`publish_safeguards_failed`). Nothing is published by these capabilities. Contracts: `docs/contracts/website-editor.md`, `docs/contracts/website-design.md`.
