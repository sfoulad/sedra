# ADR 0020: One Sedra theme for every new website

Status: accepted (owner decision 2026-12-03).

**Context.** The owner decided on 2026-12-03: "We will focus on one premium, highly customizable Sedra theme and
continuously perfect it instead of maintaining multiple themes." Until now the Theme Store (D4, 2026-12-08 in the
storefront and app contract docs) offered ten themes next to the Sedra theme, and Website Studio let a merchant switch
between them. Maintaining several themes splits the work that makes one theme excellent (responsive, accessible, every
section editable with tap-to-edit, live preview, draft persistence, reordering and Undo/Redo). This supersedes the
multi-theme Theme Store direction: choosing among themes, and building further themes. It does not change the manifest
format, the shared rendering engine or the Website Studio editing contract.

**Decision.**

1. **The Sedra theme (`sedra`) is the single standard theme for new websites** (`DEFAULT_THEME_ID`). `createSite` already
   creates every website on it. No further themes are developed; effort goes into making the Sedra theme fully
   customizable (branding, colours, fonts, images, sections and layout options), responsive, accessible and professional.
2. **Theme choice is closed.** A website may select the Sedra theme or keep the theme it already has (`site.theme_id`).
   Any other theme is refused with a `409 conflict`, `details.reason = "theme_retired"` (`assertThemeSelectable` in
   `lib/foulad/website.ts`). Enforced at: `updateDraft` (`theme_id`), `validateDraft` (issue code `theme_retired` at
   `/theme_id`, not a throw), `createPreviewToken` (`theme_id`), `professionalDraft` (`website.apply_template`,
   including `mode: "switch"`), and through them the app routes and the `website.update_draft`, `website.validate_draft`,
   `website.preview_link` and `website.apply_template` capabilities and MCP tools. Website Studio's theme list is the
   Sedra theme only (`STUDIO_THEME_IDS`).
3. **Existing websites are preserved.** A website on another theme keeps editing, previewing, scheduling and publishing
   on that theme. Rollback and restoring a version on another theme keep working because they are the site's own
   history, not a choice. Nothing changes a published website automatically; a safe migration to the Sedra theme is a
   later, separate decision.
4. **Catalogue and contracts stay additive.** `website.themes.list` and `website.themes.get` still list every theme and
   gain `selectable` (true for the Sedra theme and the website's current theme) and `retired` (true for every theme
   other than Sedra). Existing manifests, favourites and the other themes' goldens are untouched.
5. **One rendering engine, one editing contract.** There is still one storefront renderer and one Website Studio
   contract ([contracts/website-studio.md](../contracts/website-studio.md)). This ADR is the only statement of theme
   policy; other documents point here and do not restate it.

**Consequences.**

- New websites cannot move to Classic, Essential, Editorial, Market or any other theme, in the app or through AI
  assistants; assistants are told in the capability descriptions that new websites use the Sedra theme.
- The retired themes stay in the repository and in the catalogue until a migration exists; their goldens and manifests
  keep passing, but no new feature work targets them.
- A site on a retired theme can still switch to Sedra (always selectable); it cannot go back after switching, because
  the retired theme is no longer its current theme.
- Clients decode two new additive booleans and may hide non-selectable themes; no field is removed or renamed.
