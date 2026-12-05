# Changelog fragments

Do not edit `foulad/CHANGELOG.md` in a pull request. Every PR used to edit its top, so each merge conflicted with
every queued PR and forced a full CI re-run. Add one fragment file here instead; a new file never conflicts.

## Adding one

Create `foulad/changelog.d/<short-name>.md` (kebab-case, unique to your change, for example `storefront-sign-in-panel.md`):

```md
storefront: one sign-in panel everywhere

- Storefront, customer authentication v2. What changed, who is affected, and any contract note (additive or not).
- More bullets or paragraphs, in the same style as the existing CHANGELOG.
```

- Line 1 is the title (plain text, no `#`). It becomes `## Unreleased (<title>)`.
- Then a blank line and the body, as Markdown.
- Files named `README.md` or starting with `.` are ignored.

## At release time

Run from the repository root before tagging `foulad-vX.Y.Z` (see `foulad/docs/deployment.md`, Releases):

```bash
node foulad/tools/ops/changelog-collect.mjs --dry-run   # print what would be added
node foulad/tools/ops/changelog-collect.mjs             # fold the fragments into foulad/CHANGELOG.md and delete them
```

The sections are inserted under the `# Sedra changelog` heading, above the existing entries, in file name order.
Commit the result with the release. Existing CHANGELOG entries are never rewritten.
