import { cleanClientName, describeClient, PERMISSION_CATALOG, SCOPE_INFO, AuthorizeBody } from "../ai-authorization"
import { ALL_SCOPES } from "../authz"

describe("AI authorization (OAuth consent)", () => {
  it("never offers payments:sensitive in any access level", () => {
    for (const a of PERMISSION_CATALOG().access_levels) expect(a.scopes).not.toContain("payments:sensitive")
  })
  it("read-only access has only reading permissions", () => {
    const ro = PERMISSION_CATALOG().access_levels.find((a) => a.key === "read_only")!
    expect(ro.scopes.every((s) => s.endsWith(":read"))).toBe(true)
  })
  it("every scope has an English and Arabic description", () => {
    for (const s of ALL_SCOPES) { expect(SCOPE_INFO[s].en.length).toBeGreaterThan(5); expect(SCOPE_INFO[s].ar.length).toBeGreaterThan(3) }
  })
  it("a redirect host alone never verifies an assistant (dynamically registered clients are unverified)", () => {
    const dcr = describeClient({ name: "Claude", client_id: "Xk2c9AbQ1pLm0zR7", redirect_uri: "https://claude.ai/api/mcp/auth_callback" })
    expect(dcr.identity).toBe("unverified")
    expect(dcr.verified_platform).toBeNull()
    expect(dcr.verified_domain).toBeNull()
    expect(dcr.redirect_host).toBe("claude.ai") // still shown, as information
    expect(dcr.name).toBe("Claude") // self-declared
    expect(describeClient({ redirect_uri: "https://chatgpt.com/connector/oauth/x" }).name).toBe("AI assistant")
    expect(describeClient({ name: "Claude", redirect_uri: "https://evil.example/cb" }).redirect_host).toBe("evil.example")
  })
  it("verifies only a pinned CIMD client_id URL, and only with the gateway's signed attestation", () => {
    const CC = "https://claude.ai/oauth/claude-code-client-metadata"
    const cc = describeClient({ name: "Claude Code", client_id: CC, redirect_uri: "http://localhost:4000/callback" }, { cimdAttested: true })
    expect(cc).toMatchObject({ identity: "verified_domain", verified_domain: "claude.ai", verified_platform: "Claude Code", metadata_host: "claude.ai", redirect_host: "localhost:4000" })
    // Claude (claude.ai web and mobile): verified only with its published callback.
    const CA = "https://claude.ai/oauth/mcp-oauth-client-metadata"
    expect(describeClient({ name: "Claude", client_id: CA, redirect_uri: "https://claude.ai/api/mcp/auth_callback" }, { cimdAttested: true })).toMatchObject({ identity: "verified_domain", verified_platform: "Claude" })
    for (const r of ["https://evil.example/cb", "https://claude.ai/api/mcp/auth_callback?x=1", undefined])
      expect(describeClient({ name: "Claude", client_id: CA, redirect_uri: r }, { cimdAttested: true })).toMatchObject({ identity: "unverified", verified_platform: null })
    // A direct API call naming the pinned URL (no attestation) is not verified.
    expect(describeClient({ name: "Claude Code", client_id: CC })).toMatchObject({ identity: "unverified", verified_domain: null, verified_platform: null })
    const other = describeClient({ name: "Acme", client_id: "https://agent.acme.example/client.json" }, { cimdAttested: true })
    expect(other).toMatchObject({ identity: "unverified", verified_domain: null, verified_platform: null, metadata_host: "agent.acme.example" })
    // Other documents on the same host (open redirects, user content), look-alikes and subdomains are not verified.
    for (const id of ["https://claude.ai/x", "https://claude.ai/redirect?to=https://evil.example/doc.json", `${CC}/`, `${CC}?x=1`, "https://evilclaude.ai/x", "https://claude.ai.evil.example/x", "https://foo.claude.ai/x", "https://xchatgpt.com/x"]) {
      expect(describeClient({ client_id: id }, { cimdAttested: true })).toMatchObject({ identity: "unverified", verified_platform: null, verified_domain: null })
    }
  })
  it("verifies ChatGPT only for its pinned client_id and stable callback, with the gateway attestation", () => {
    const G = "https://chatgpt.com/oauth/client.json", R = "https://chatgpt.com/connector_platform_oauth_redirect"
    expect(describeClient({ name: "ChatGPT", client_id: G, redirect_uri: R }, { cimdAttested: true })).toMatchObject({ identity: "verified_domain", verified_domain: "chatgpt.com", verified_platform: "ChatGPT" })
    // No attestation, a different or decorated redirect, the per-app forms and a DCR client named ChatGPT are unverified.
    for (const [ci, o] of [
      [{ name: "ChatGPT", client_id: G, redirect_uri: R }, {}],
      [{ name: "ChatGPT", client_id: G, redirect_uri: "https://chatgpt.com/connector/oauth/abc123" }, { cimdAttested: true }],
      [{ name: "ChatGPT", client_id: G, redirect_uri: `${R}?x=1` }, { cimdAttested: true }],
      [{ name: "ChatGPT", client_id: G, redirect_uri: "https://chatgpt.com.evil.example/connector_platform_oauth_redirect" }, { cimdAttested: true }],
      [{ name: "ChatGPT", client_id: "https://chatgpt.com/oauth/abc123/client.json", redirect_uri: "https://chatgpt.com/connector/oauth/abc123" }, { cimdAttested: true }],
      [{ name: "ChatGPT", client_id: `${G}/`, redirect_uri: R }, { cimdAttested: true }],
      [{ name: "ChatGPT", client_id: "Xk2c9AbQ1pLm0zR7", redirect_uri: R }, { cimdAttested: true }],
    ] as const) expect(describeClient(ci as any, o)).toMatchObject({ identity: "unverified", verified_domain: null, verified_platform: null })
  })
  it("strips control, format and bidi characters from the self-declared name", () => {
    expect(describeClient({ name: "Cla‮ude\u0000​  Code\n" }).name).toBe("Claude Code")
    expect(cleanClientName("‮⁦\u0007")).toBeNull()
    expect(describeClient({ name: "‮" }).name).toBe("AI assistant")
  })
  it("never treats http, IP literals, userinfo or path-less ids as verified", () => {
    for (const id of ["http://claude.ai/x", "https://127.0.0.1/x", "https://[::1]/x", "https://user@claude.ai/x", "https://claude.ai", "https://localhost/x", "client_abc", "https://claude.ai/x#f"])
      expect(describeClient({ client_id: id }).identity).toBe("unverified")
  })
  it("rejects unknown access levels and scopes", () => {
    expect(AuthorizeBody.safeParse({ tenant: "qa", access: "owner", client: {} }).success).toBe(false)
    expect(AuthorizeBody.safeParse({ tenant: "qa", access: "assistant", scopes: ["admin:all"], client: {} }).success).toBe(false)
    expect(AuthorizeBody.safeParse({ tenant: "qa", access: "read_only", client: { name: "Claude" } }).success).toBe(true)
  })
})
