mcp: customer write scope and a capability consistency gate

- Core: new scope `customers:write` (additive) for `customers.kind.set`, `customers.business.create`, `customers.contact.update`, `customers.relationship.set` and `customers.notes.update`. `website.preview_link`, `campaigns.preview_link` and `domains.check` use `storefront:write`. New assistant and operator credentials include these like other write scopes. Existing credentials are not changed: they hold `customers:write` only once their owner adds it (no migration, no automatic grant).
- Core: write and proposal tools require a write scope and at least the operator role, and are reported as `usable` accordingly.
- Core: new permission `customers.notes` (additive in the permission catalog). It follows `customers.manage` unless granted or withdrawn on its own, so nobody's access changes. The app customer update route asks for it when notes are sent.
- Tests: a consistency gate covers every capability (scope, role, approval, people-only, cross-business) through the real pipeline.
