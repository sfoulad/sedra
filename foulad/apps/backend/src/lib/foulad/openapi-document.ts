import { describeCapability, listEnabledCapabilities } from "./capabilities"
import { isPublicAgentCapability } from "./public-agent-operations"

type Visibility = "public" | "internal"

/** Restricted-operation flags: they describe who is refused, so they exist only in the internal document. */
const INTERNAL_ONLY_EXTENSIONS = ["x-sedra-human-only", "x-sedra-platform-only"]

/**
 * OpenAPI 3.1 for the Agent API, generated from the capability registry.
 *  - "public": only released, approved operations (public-agent-operations.ts), never a human-only or platform-only one,
 *    without restricted-operation flags. This is what the unauthenticated endpoint serves.
 *  - "internal": every enabled capability, for platform administrators and engineering.
 * Visibility only decides what is described. Authorisation is enforced by the capability pipeline on every call.
 */
export function buildAgentOpenApi(visibility: Visibility, serverUrl: string) {
  const paths: Record<string, any> = {}
  for (const c of listEnabledCapabilities()) {
    const d = describeCapability(c)
    if (visibility === "public" && (!isPublicAgentCapability(d.name) || d.human_only || d.platform_only)) continue
    const op: Record<string, any> = {
      operationId: d.name.replace(/\./g, "_"),
      summary: d.title,
      description: `${d.description}\n\nScope: \`${d.scope}\`. Min role: \`${d.min_role}\`.${d.requires_approval ? " Requires human approval." : ""}`,
      tags: [d.name.split(".")[0]],
      "x-sedra-capability": d.name,
      "x-sedra-mcp-tool": d.name.replace(/\./g, "_"),
      "x-sedra-action": d.action,
      "x-sedra-scope": d.scope,
      "x-sedra-min-role": d.min_role,
      "x-sedra-tenant-scoped": d.tenant_scoped,
      "x-sedra-requires-approval": d.requires_approval,
      "x-sedra-supports-dry-run": d.supports_dry_run,
      "x-sedra-vendor-aware": d.vendor_aware,
      "x-sedra-human-only": d.human_only,
      "x-sedra-platform-only": d.platform_only,
      "x-sedra-untrusted-content": d.returns_untrusted_content,
      security: [{ bearer: [] }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: {
                ...(d.tenant_scoped ? { tenant: { type: "string", description: "Business id (ten_...) or handle" } } : {}),
                input: d.input_schema,
                ...(d.requires_idempotency_key ? { idempotency_key: { type: "string", minLength: 8, maxLength: 128 }, dry_run: { type: "boolean" } } : {}),
                ...(d.requires_approval ? { reason: { type: "string" } } : {}),
              },
              required: [...(d.tenant_scoped ? ["tenant"] : []), ...(d.requires_idempotency_key ? ["idempotency_key"] : [])],
            },
          },
        },
      },
      responses: {
        "200": { description: "Success or dry-run", content: { "application/json": { schema: { $ref: "#/components/schemas/InvokeResult" } } } },
        "202": { description: "Pending human approval", content: { "application/json": { schema: { $ref: "#/components/schemas/InvokeResult" } } } },
        "4XX": { description: "Error", content: { "application/json": { schema: { $ref: "#/components/schemas/InvokeResult" } } } },
      },
    }
    if (visibility === "public") for (const k of INTERNAL_ONLY_EXTENSIONS) delete op[k]
    paths[`/sedra/agent/invoke/${d.name}`] = { post: op }
  }
  return {
    openapi: "3.1.0",
    info: { title: "Sedra Agent API", version: "0.1.0", description: "Deterministic business capabilities for authorized AI assistants and integrations (BYOA). The Sedra MCP gateway exposes the same capabilities as MCP tools." },
    servers: [{ url: serverUrl }],
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Sedra API client credential (sdr_ai_...)" } },
      schemas: {
        InvokeResult: {
          type: "object",
          properties: {
            ok: { type: "boolean" },
            status: { enum: ["success", "dry_run", "pending_approval", "replayed", "error"] },
            capability: { type: "string" },
            tenant_id: { type: ["string", "null"] },
            data: {},
            approval_id: { type: "string" },
            error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" }, details: {} } },
            meta: { type: "object" },
          },
        },
      },
    },
    paths,
  }
}
