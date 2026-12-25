/**
 * MCP session binding (no Worker-only imports). Unit-tested and exercised end to end (fake Sedra Core plus the real
 * Worker under wrangler dev) in test/session-binding.test.mjs.
 *
 * The MCP library keeps one Durable Object per `Mcp-Session-Id` and hands it the caller's props only when the object
 * starts. On its own that means the session id, not the credential, decides who a request runs as. Here:
 * - at `initialize` the session is bound to sha256(Sedra credential) in the session object's own storage
 *   (strongly consistent; the credential itself is never stored there);
 * - every later request that names a session must present the same credential, or it gets 404 "Session not found"
 *   (indistinguishable from an unknown session, and the session itself is left alone);
 * - each request carries its own auth context in an internal header that the Worker always overwrites; the object's
 *   start props are empty except on `initialize` of a new session id, where they carry the opener's context so the
 *   initialize response's instructions match that credential (used once, never stored), so a restarted object
 *   cannot adopt anyone's identity;
 * - revocation follows the credential: Sedra re-checks it on every call, a revoked OAuth grant fails at the resource
 *   server, and a new credential cannot take over the old session.
 */

/** The per-request auth context: the Sedra credential behind this request and the actor it resolved to. */
/**
 * `activation: "pending"`: Sedra Core created the connection as pending; the token endpoint activates it when the
 * client exchanges the code (then the flag and `authz`, the authorization state id, are dropped from the grant).
 */
export type AuthProps = { apiToken: string; actorId?: string; actorName?: string; activation?: "pending"; authz?: string }

/** Internal header, Worker -> session object only. Any value a client sends is removed before forwarding. */
export const SESSION_AUTH_HEADER = "x-sedra-mcp-auth"
/** Storage key in the session object: sha256 hex of the credential that opened the session. */
export const BINDING_KEY = "sedra:credential_sha256"
/**
 * Storage key where the MCP library persists start-time props. Sessions opened before binding existed hold a plaintext
 * Sedra credential there; the session object deletes it whenever it is found (see FouladMCP.scrubLegacyProps).
 */
export const LEGACY_PROPS_KEY = "props"
/** Start prop holding the opener's encoded auth context; set only on initialize of a new session (see bindSessions). */
export const START_AUTH_PROP = "sedraStartAuth"

/** Session ids the library issues (DurableObjectId.toString()): 64 lowercase hex characters. */
export const isSessionId = (s: string | null): s is string => !!s && /^[0-9a-f]{64}$/.test(s)

/**
 * Fingerprint of a bearer credential for the session binding. Plain SHA-256 is deliberate: the input is a random,
 * high-entropy API credential (sdr_/fos_ tokens carry 43 random base64url characters), not a person's password, so
 * there is nothing to brute-force and a slow KDF would only add latency to every MCP request.
 */
export async function credentialHash(token: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

/** Constant-time comparison of two hex digests. */
export function sameHash(a: unknown, b: unknown): boolean {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length || a.length === 0) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export function encodeAuth(p: AuthProps): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ apiToken: p.apiToken, actorId: p.actorId, actorName: p.actorName }))
  let bin = ""
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin)
}

export function decodeAuth(v: string | null | undefined): AuthProps | null {
  if (!v) return null
  try {
    const bin = atob(v)
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))))
    return p && typeof p.apiToken === "string" && p.apiToken ? p : null
  } catch {
    return null
  }
}

/** JSON-RPC "Session not found", the answer the MCP library gives for an unknown session (clients re-initialize). */
export function sessionNotFound(): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null }), {
    status: 404,
    headers: { "content-type": "application/json" },
  })
}

/** True for Sedra Core's own error envelope: `{ ok: false, status: "error", error: { code, ... } }`. */
export function isSedraError(body: unknown): boolean {
  const b = body as any
  return !!b && typeof b === "object" && b.ok === false && b.status === "error" && !!b.error && typeof b.error.code === "string" && b.error.code.length > 0
}

/**
 * What the gateway does with a refresh, given Sedra's answer to the credential check (status null = unreachable;
 * body = the parsed JSON body, if any). invalid_grant also revokes the grant, permanently, so it is reserved for
 * answers that can only come from Sedra itself saying the connection is gone:
 * - 401 / 403: the credential is revoked, expired or no longer allowed;
 * - 404 with Sedra's own error envelope: Sedra no longer knows the connection.
 * Everything else that is not a 2xx (429, 5xx, network errors, and any 4xx without Sedra's envelope, such as a
 * hosting or routing fault answering 400/404/405) is temporary, so a platform incident never revokes grants.
 */
export function refreshDecision(status: number | null, body?: unknown): "ok" | "invalid_grant" | "temporarily_unavailable" {
  if (status === null) return "temporarily_unavailable"
  if (status >= 200 && status < 300) return "ok"
  if (status === 401 || status === 403) return "invalid_grant"
  if (status === 404 && isSedraError(body)) return "invalid_grant"
  return "temporarily_unavailable"
}

/** The RPC surface the session object exposes for binding (implemented by FouladMCP). */
export interface SessionBindingStub {
  sedraBindCredential(hash: string): Promise<boolean>
  sedraCredentialMatches(hash: string): Promise<boolean>
}

type Handler = { fetch(request: Request, env: any, ctx: any): Promise<Response> }

/**
 * Wraps a `McpAgent.serve()` handler (Streamable HTTP, including its GET SSE stream and DELETE). `ctx.props` are the
 * props the OAuth resource server resolved for THIS request (an OAuth grant's props, or a Sedra credential checked
 * against Sedra just now).
 */
/** JSON-RPC methods that re-check the credential with Sedra before they are answered. */
/**
 * initialize and tools/list, plus the resource and prompt methods that answer from the session's 60 s catalogue cache
 * (sedra://whoami, sedra://capabilities, workspace text). tools/call is not listed: Sedra checks the credential on every
 * call itself, so a revoked connection cannot act (an extra round trip per call would add latency for nothing).
 */
export const LIVE_CHECK_METHODS = ["initialize", "tools/list", "resources/list", "resources/read", "prompts/list", "prompts/get"]
export async function rpcMethods(request: Request): Promise<string[]> {
  if (request.method !== "POST") return []
  const j: any = await request.clone().json().catch(() => null)
  return (Array.isArray(j) ? j : [j]).map((m) => (typeof m?.method === "string" ? m.method : "")).filter(Boolean)
}

export function bindSessions(handler: Handler, namespace: (env: any) => DurableObjectNamespace, o: { live?: (env: any, apiToken: string) => Promise<boolean> } = {}): Handler {
  const stubFor = (env: any, sid: string) => {
    const ns = namespace(env)
    return ns.get(ns.idFromName(`streamable-http:${sid}`)) as unknown as SessionBindingStub
  }
  return {
    async fetch(request, env, ctx) {
      if (request.method === "OPTIONS") return handler.fetch(request, env, ctx)
      const props = ctx?.props as AuthProps | undefined
      if (!props?.apiToken) return new Response("Unauthorized", { status: 401 })
      const hash = await credentialHash(props.apiToken)
      if (o.live && (await rpcMethods(request)).some((m) => LIVE_CHECK_METHODS.includes(m)) && !(await o.live(env, props.apiToken))) {
        return new Response(JSON.stringify({ error: "invalid_token", error_description: "This Sedra connection was disconnected or expired. Connect again." }), {
          status: 401, headers: { "content-type": "application/json", "www-authenticate": 'Bearer error="invalid_token"' },
        })
      }

      const sid = request.headers.get("mcp-session-id")
      if (sid !== null) {
        if (!isSessionId(sid)) return sessionNotFound()
        // A session answers only to the credential that opened it. Unknown, unbound (opened before binding existed)
        // and foreign sessions all look the same to the caller.
        if (!(await stubFor(env, sid).sedraCredentialMatches(hash))) return sessionNotFound()
      }

      const headers = new Headers(request.headers)
      headers.set(SESSION_AUTH_HEADER, encodeAuth(props))
      const forwarded = new Request(request, { headers })
      // Identity travels per request in SESSION_AUTH_HEADER. Start props are empty, except on initialize (a new session
      // id is created by this very request), where they carry the opener's context for the instructions only.
      const opening = sid === null && request.method === "POST"
      const innerCtx = { props: opening ? { [START_AUTH_PROP]: encodeAuth(props) } : {}, waitUntil: (p: Promise<unknown>) => ctx.waitUntil(p), passThroughOnException: () => ctx.passThroughOnException?.() }
      const res = await handler.fetch(forwarded, env, innerCtx)

      // initialize: the library created a new session; bind it before the client can learn its id.
      const created = res.headers.get("mcp-session-id")
      if (sid === null && request.method === "POST" && res.ok && created) {
        let bound = false
        try {
          bound = isSessionId(created) && (await stubFor(env, created).sedraBindCredential(hash))
        } catch {
          bound = false
        }
        if (!bound) {
          await res.body?.cancel().catch(() => {})
          return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message: "Could not start the session; try again" }, id: null }), {
            status: 500,
            headers: { "content-type": "application/json" },
          })
        }
      }
      return res
    },
  }
}
