import { ALL_SCOPES, PEOPLE_ONLY_SCOPES, hasScope, type Actor, type Scope } from "./authz"
import type { Capability } from "./registry"
import { FouladError } from "./errors"

/**
 * Capability scope policy: the ONE place that decides which scope a call needs, whatever the capability declares.
 *
 * Four classes, kept apart (docs/capability-scopes.md):
 *  - read     `<domain>:read`            reads data; changes nothing.
 *  - write    `<domain>:write`           executes a change directly.
 *  - propose  `proposals:create`         creates an approval request for a person; executes nothing. Satisfied by itself or,
 *                                        for compatibility, by any write scope (so existing assistants keep proposing).
 *  - approve  (no scope exists)          a signed-in person's decision (decideApproval refuses every non-user actor). No scope
 *                                        grants it and none ever may: ALL_SCOPES must never contain an approve scope.
 * plus `payments:sensitive`, which no assistant is granted.
 *
 * A read-class scope can never authorise a capability whose action is not "read", and a capability whose declaration
 * disagrees with its action is refused (deny by default), for every actor. Used by the pipeline, the tool catalogue
 * ("usable"), the reconciliation report and the one route that checks a capability's scope itself.
 */
export type ScopeClass = "read" | "write" | "propose" | "sensitive"

export const PROPOSE_SCOPE: Scope = "proposals:create"

export function scopeClassOf(scope: string): ScopeClass | null {
  if (scope === PROPOSE_SCOPE) return "propose"
  if (scope === "payments:sensitive") return "sensitive"
  if (scope.endsWith(":read")) return "read"
  if (scope.endsWith(":write")) return "write"
  return null
}

/** Why the capability's declaration is unusable (null = consistent). Compared with the action type, not trusted. */
export function declarationProblem(cap: Pick<Capability, "action" | "scope">): string | null {
  const cls = scopeClassOf(cap.scope)
  if (!(ALL_SCOPES as readonly string[]).includes(cap.scope) || cls === null) return `scope "${cap.scope}" is not a known scope`
  if (cap.action === "read") return cls === "read" ? null : `read capability declares ${cls}-class scope "${cap.scope}"`
  if (cls === "read") return `${cap.action} capability declares read-class scope "${cap.scope}"`
  if (cls === "propose") return cap.action === "write" ? null : `${cap.action} capability declares propose-class scope "${cap.scope}"`
  return null
}

/** The effect of a call by a non-person can be an approval request instead of the change itself. */
export const mayPropose = (cap: Pick<Capability, "action" | "humanApproval" | "apiClientApproval">) =>
  cap.action === "sensitive" || !!cap.humanApproval || !!cap.apiClientApproval

const holdsAnyWrite = (actor: Actor) => actor.scopes === "*" || actor.scopes.some((s) => scopeClassOf(s) === "write")

/** Holds the scope. The propose scope is also held by anyone with a write scope (propose never implies write). */
export function holdsScope(actor: Actor, scope: Scope): boolean {
  return hasScope(actor, scope) || (scope === PROPOSE_SCOPE && holdsAnyWrite(actor))
}

/** Holds the scope that lets the actor create a proposal for `cap` without being allowed to execute it. */
const mayOnlyPropose = (actor: Actor, cap: Pick<Capability, "scope" | "action" | "humanApproval" | "apiClientApproval">) =>
  mayPropose(cap) && scopeClassOf(cap.scope) === "write" && !PEOPLE_ONLY_SCOPES.includes(cap.scope) && hasScope(actor, PROPOSE_SCOPE)

export type ScopeVerdict = { ok: true } | { ok: false; reason: "missing_scope" | "scope_declaration_inconsistent"; scope: Scope; needed_class: ScopeClass; message: string }

/**
 * mode "direct": the call would execute (or read) as asked: needs the capability's own scope (a read-class
 *   scope for reads, a write-class scope for writes).
 * mode "propose": the call only creates an approval request: the capability's scope or the propose scope.
 * mode "any": before the mode is known (listing and the first gate): either of the above.
 */
export function scopeVerdict(actor: Actor, cap: Pick<Capability, "name" | "scope" | "action" | "humanApproval" | "apiClientApproval">, mode: "direct" | "propose" | "any"): ScopeVerdict {
  const bad = declarationProblem(cap)
  if (bad) return { ok: false, reason: "scope_declaration_inconsistent", scope: cap.scope, needed_class: cap.action === "read" ? "read" : "write", message: `Capability ${cap.name} is refused: ${bad}` }
  const cls = scopeClassOf(cap.scope)!
  const own = holdsScope(actor, cap.scope)
  const viaPropose = mode !== "direct" && mayOnlyPropose(actor, cap)
  if (own || viaPropose) return { ok: true }
  const needed = mode === "propose" && cls === "write" ? `${cap.scope} or ${PROPOSE_SCOPE}` : cap.scope
  return { ok: false, reason: "missing_scope", scope: cap.scope, needed_class: cls, message: `Missing scope ${needed}` }
}

/** The capability may appear in a connection's tool list and be called: its first gate would not refuse it for scope. */
export const scopeAllows = (actor: Actor, cap: Parameters<typeof scopeVerdict>[1]) => scopeVerdict(actor, cap, "any").ok

/** The refusal for a failed scope verdict: names the scope the connection needs (the same shape on every entry point). */
export function scopeError(v: Extract<ScopeVerdict, { ok: false }>) {
  return new FouladError("forbidden", v.message, { reason: v.reason, scope: v.scope, scope_class: v.needed_class })
}
