/** Thin client for the Sedra Agent API. The backend is the security authority. */
export type CapabilityDescriptor = {
  name: string
  title: string
  description: string
  action: "read" | "write" | "sensitive"
  scope: string
  min_role: string
  tenant_scoped: boolean
  requires_approval: boolean
  /** Part-gated: a call by an assistant may become an approval request (Core: apiClientApproval). */
  assistant_approval?: { reason: string }
  requires_idempotency_key: boolean
  supports_dry_run: boolean
  /** Core 2026-12-25+: a real preview exists. Absent on an older Core: fall back to supports_dry_run. */
  dry_run_preview?: boolean
  /** Optional explicit hints from Core; the capability name decides when absent (tools.ts). */
  idempotent?: boolean
  destructive?: boolean
  open_world?: boolean
  returns_untrusted_content: boolean
  input_schema: any
  /**
   * Core: { alias: key } for an input key whose own name the gateway takes (reason, ...). The tool offers the alias in place of
   * the key and Core renames it back before validation. Absent on an older Core: the schema is offered as it is.
   */
  input_aliases?: Record<string, string>
  /** Core: input keys carried by the gateway's own argument of the same name (dry_run); the tool offers the gateway's. */
  gateway_inputs?: string[]
  usable: boolean
  /** Platform administration only. Core never describes these to a credential (ADR 0015); refused here too. */
  platform_only?: boolean
  human_only?: boolean
}

export type Catalog = {
  actor: { id: string; name?: string; scopes: string[] | "*"; memberships: Record<string, string> }
  capabilities: CapabilityDescriptor[]
}

export class FouladApi {
  constructor(private baseUrl: string, private token: string) {}

  private async req(path: string, init: RequestInit = {}) {
    const res = await fetch(this.baseUrl.replace(/\/$/, "") + path, {
      ...init,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.token}`,
        "x-foulad-channel": "mcp",
        "user-agent": "sedra-mcp-gateway/0.2",
        ...(init.headers ?? {}),
      },
    })
    const text = await res.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      json = { ok: false, status: "error", error: { code: "upstream_error", message: `Sedra returned HTTP ${res.status}` } }
    }
    return { status: res.status, json }
  }

  async catalog(): Promise<Catalog> {
    const r = await this.req("/sedra/agent/capabilities")
    if (r.status !== 200) throw new Error(r.json?.error?.message ?? `capabilities: HTTP ${r.status}`)
    return r.json
  }

  invoke(capability: string, body: Record<string, unknown>) {
    return this.req(`/sedra/agent/invoke/${encodeURIComponent(capability)}`, { method: "POST", body: JSON.stringify(body) })
  }
}

export const isFouladToken = (t: string) => /^(fos|sdr)_(ai|int)_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/.test(t)
