agent API: the unauthenticated OpenAPI document describes released operations only

- `GET /sedra/openapi` (and the legacy `/foulad/openapi`) now describes only the approved public operations (135, the same set the developer portal publishes), generated from the capability registry and `lib/foulad/public-agent-operations.ts`. Human-only, platform-only and unpublished operations, and the restricted-operation flags (`x-sedra-human-only`, `x-sedra-platform-only`), are no longer in it. Every previously released operation is unchanged.
- New `GET /sedra/app/admin/openapi` (alias `/foulad/app/admin/openapi`): the complete specification for platform administrators only (signed-in people; API and AI credentials refused; audited; never cached).
- Authorisation is unchanged and independent of visibility: the capability pipeline still refuses human-only, platform-only, out-of-scope and cross-business calls on every request.
- Publishing an operation is a reviewed change to `public-agent-operations.ts`. Tests pin the list against the registry (no restricted or missing capability), the public document against internal references, and the HTTP behaviour including negative controls.
