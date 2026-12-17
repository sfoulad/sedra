agent API: customers.search keeps its released sort input (additive fix)

- `customers.search` `sort` is again free text up to 30 characters, exactly as released, so existing agent clients and the public contract do not break (oasdiff flagged the enum as breaking). A value that names a supported order (activity, name, created, company) still orders; any other value is ignored (activity order), as it was before the classification work.
- New optional `order_by` (activity | name | created | company) is the validated ordering for new clients; an unknown value is refused with `invalid_sort`. It wins over `sort`. The app route `GET customers?sort` is unchanged.
- Additive only: no released field is removed or narrowed. Needs the public Developer Portal re-sync (portal #24) after deploy.
