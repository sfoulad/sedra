import { z } from "zod"
import { defineCapability } from "../registry"
import { EVIDENCE_SOURCES, approveCaptureResolution, listCaptureResolutions, proposeCaptureResolution, rejectCaptureResolution } from "../payment-capture-resolution"

/**
 * Uncertain payment captures (lib/foulad/payment-capture-resolution.ts): one person proposes the outcome with evidence, a different
 * person decides. AI assistants and integrations can read and propose, never decide.
 */
const Id = z.string().min(3).max(64)
const Note = z.string().trim().min(5).max(500)

defineCapability({
  name: "payments.capture_resolutions.list",
  title: "Payment captures waiting to be resolved",
  description: "Lists payment captures whose outcome is not yet known (uncertain, or interrupted), with the resolutions proposed for each. Read only.",
  action: "read", scope: "orders:read", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true,
  input: z.object({ limit: z.number().int().min(1).max(100).optional() }).strict(),
  handler: async (ctx, i) => listCaptureResolutions(ctx, i.limit),
})

defineCapability({
  name: "payments.capture_resolutions.propose",
  title: "Propose the outcome of an uncertain capture",
  description: "Proposes whether an uncertain payment capture was captured or not, with the evidence. It changes nothing about the payment: a DIFFERENT authorised person must approve it. 'captured' is accepted only while the payment provider itself confirms the money; no document replaces that. 'not_captured' needs the provider's answer or, when the provider cannot be asked, independently verified financial evidence (statement or portal reference). Nothing is ever captured or retried by a resolution. AI assistants can only PROPOSE it: an authorised person approves the proposal in the Sedra app and becomes its proposer, and another person decides it.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.capture_resolve_propose", tenantScoped: true, humanApproval: true,
  input: z.object({ attempt_id: Id, outcome: z.enum(["captured", "not_captured"]), evidence_source: z.enum(EVIDENCE_SOURCES), evidence_reference: z.string().trim().min(3).max(120), evidence_note: Note }).strict(),
  preview: async (_ctx, i) => ({ will_propose: { attempt_id: i.attempt_id, outcome: i.outcome, evidence_source: i.evidence_source, evidence_reference: i.evidence_reference }, payment_is_not_changed: true }),
  handler: async (ctx, i) => proposeCaptureResolution(ctx, i as any),
})

defineCapability({
  name: "payments.capture_resolutions.approve",
  title: "Approve the outcome of an uncertain capture",
  description: "Approves a proposed resolution after checking it. Only a signed-in person other than the proposer, with the approval permission (default: owners). The provider is asked again: 'captured' is recorded only with its confirmation; 'not_captured' is refused when it shows the money, and needs the approver's own verification reference when it cannot be asked. The provider is never asked to capture.",
  action: "write", scope: "orders:write", minRole: "viewer", permission: "payments.capture_resolve_approve", tenantScoped: true, humanOnly: true,
  input: z.object({ resolution_id: Id, note: Note, verification_reference: z.string().trim().min(3).max(120).optional() }).strict(),
  handler: async (ctx, i) => approveCaptureResolution(ctx, i as any),
})

defineCapability({
  name: "payments.capture_resolutions.reject",
  title: "Reject or withdraw a proposed resolution",
  description: "Rejects a proposed resolution (approvers), or withdraws one's own. The capture stays uncertain and a new proposal can be made. People only.",
  action: "write", scope: "orders:write", minRole: "viewer", tenantScoped: true, humanOnly: true,
  input: z.object({ resolution_id: Id, note: Note }).strict(),
  handler: async (ctx, i) => rejectCaptureResolution(ctx, i as any),
})
