import { model } from "@medusajs/framework/utils"

/**
 * Machine identities: external AI assistants (BYOA), integration services and
 * gateways. Only a SHA-256 hash of the secret is stored. The public
 * `key_prefix` is used for lookup; comparison is constant-time.
 */
export const ApiClient = model.define("foulad_api_client", {
  id: model.id({ prefix: "apic" }).primaryKey(),
  name: model.text(),
  kind: model.enum(["ai_assistant", "integration", "gateway"]).default("ai_assistant"),
  key_prefix: model.text().unique(),
  key_hash: model.text(),
  scopes: model.json().default({ scopes: [] } as any),
  status: model.enum(["active", "revoked"]).default("active"),
  last_used_at: model.dateTime().nullable(),
  expires_at: model.dateTime().nullable(),
  created_by: model.text().nullable(),
  // Authoritative test-identity flag (QA credentials): set at issue time when the issuer is a test identity or every
  // granted business is a test business. Their activity is QA activity, never production metrics.
  test_identity: model.boolean().default(false),
})
