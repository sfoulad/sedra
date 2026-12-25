# Capability scope classes, permissions, roles and the registry gate

Status: enforced in Core's pipeline (`lib/foulad/scope-policy.ts`, called from `pipeline.ts invoke()`); the registry gate runs in CI as a unit test. Risk R3 (authorization).

## The four classes

| Class | Scope | What it allows | Who holds it |
| --- | --- | --- | --- |
| read | `<domain>:read` | Read data. Changes nothing. | Every connection. The "read only" access level is exactly the `:read` scopes. |
| write | `<domain>:write` | Execute a change directly. | "Assistant" access level; custom scope lists. |
| propose | `proposals:create` | Create an approval request (a proposal) for a person to decide. Executes nothing. | Part of the Assistant preset (it lists every grantable scope but `payments:sensitive`) and of custom scope lists, never of Read only. A propose-only assistant is a custom list of read scopes plus this one. Any holder of a write scope also holds it for `approvals.revise`, so existing assistants keep answering requests for changes. |
| approve | none | A signed-in person decides an approval request. `decideApproval` refuses every non-person actor. | People only. No scope grants it and none may be added (the gate fails if a scope or capability named for approving appears). |

Also: `payments:sensitive` (never in an assistant preset; the propose scope never satisfies it), and people-only scopes (`platform:write`, never grantable; the propose scope never satisfies a capability that declares one).

Lattice: read satisfies neither write nor propose. propose never satisfies write. write satisfies propose. A capability's scope class is derived from its action type: `read` needs a `:read` scope; `write` and `sensitive` need a write-class scope (or `payments:sensitive`); the propose scope is declared only by `approvals.revise`.

## Where it is enforced (one place)

`scopeVerdict(actor, capability, mode)` in `scope-policy.ts`, used by:

1. `invoke()` first gate (mode `any`, or `propose` for an approved execution), before the rate limiter, replay lookup and dry run;
2. `invoke()` second gate, after input validation, once it is known whether the call would execute or only create an approval request (mode `direct`). A connection that holds only the propose scope can therefore create approval requests but never execute, and a dry run of a direct write is refused too;
3. the capability catalog `usable` flag (`usableBy`, so tools/list), `mcp-reconcile.ts`, the Apple on-device tool check and the one route that checks a capability's scope itself (inventory import);
4. the MCP gateway drops any listed tool whose action is not `read` but whose scope is a `:read` scope (defence in depth).

Every entry point ends in `invoke()`: MCP `tools/call` through the gateway, the agent invoke route, the app invoke route and the per-feature app routes. There is no batch or alias path that bypasses it.

A capability whose declared scope disagrees with its action type is refused for every actor, people included (403, `details.reason` `scope_declaration_inconsistent`). The error for a missing scope is the standard 403 `forbidden`, message `Missing scope <scope>` (or `<scope> or proposals:create` for a proposal capability), `details.reason` `missing_scope`, `details.scope`, `details.scope_class`.

## Permissions and roles (unchanged, restated)

Scope, minimum role and business permission are separate checks and all must pass: scope (this document), then business membership with `minRole` (`machineMinRole` for assistants on `machineAccess` capabilities), then the person's permission key (`permissions.ts`; assistants never hold people permissions unless the capability grants `machineAccess`). A permission key must exist in `PERMISSIONS`.

## Registry consistency gate

`src/lib/foulad/__tests__/capability-scope-gate.unit.spec.ts` runs over every registered capability and fails with `<capability>: <mismatch>`:

- declared action type vs scope class (read = `:read`; write and sensitive never a read scope);
- every scope is known; every permission key exists in the permission catalogue; roles are real;
- approval metadata is internally consistent (no approval metadata on reads, a reason on part-gated capabilities, `payments:sensitive` always needs approval). The gate does not decide which capabilities need approval; that policy is classified separately;
- MCP annotations agree with the action type (`readOnlyHint` only for reads; approval-gated writes are destructive);
- a read-only connection (every `:read` scope), and a connection holding one read scope alone, cannot reach, list or run any non-read capability, in any mode;
- a propose-only connection can only propose, never execute, and never reaches `payments:sensitive` or people-only capabilities;
- no approve scope or approving capability exists; people-only scopes are never grantable;
- consent invariant: a capability whose input mentions consent or terms is human-only, or carries `consentEffect: "withdraw_only"` and its input only accepts `false`. AI cannot grant customer consent;
- restricted financial operations (`payments.*`, `payments:sensitive`, refunds, reversals) are people-only, machine-refused, a proposal or approval-gated, never a direct AI write;
- a small ratchet (`KNOWN_GAPS`) of documented gaps that must be removed when fixed.

## Compatibility and the owner decision

Stored scope lists are explicit and are not rewritten. Existing Assistant connections hold neither `customers:write` nor `proposals:create`, so for them: `customers.kind.set`, `customers.business.create`, `customers.relationship.set` and `customers.contact.update` stop working until the owner grants `customers:write`, and `customers.notes.update` leaves the tool list (a published tool that was always refused to assistants). `proposals:create` is global: a connection that holds it can create an approval request for any capability whose write scope it lacks (not `payments:sensitive`, not people-only scopes), always decided by a person. Options for the owner: (a) re-consent (disconnect and connect again; a console key uses its change request), or (b) a one-time backfill that adds `customers:write` to active connections that already hold `customers:read` and a write scope, which preserves what they could already do. Option (b) is a data change and was not made.

## Known follow-ups (not changed here)

- Customer notes: `customers.notes.update` still uses `customers.manage`. Needed: permission keys `customers.notes.read` and `customers.notes.write` (default minimum role manager and operator respectively, to match today), a migration of `permission_overrides["customers.manage"]` per-person grants and withdrawals into the new keys (otherwise switching keys silently drops grants and restores withdrawn ones), notes withheld from assistant results unless the dedicated read permission is held, and removal of the `KNOWN_GAPS` entry.
- Propose-only has no consent-screen access level yet; it is available through a custom scope list.
