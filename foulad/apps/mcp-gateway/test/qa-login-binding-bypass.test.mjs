/**
 * QA final re-review (defect demonstration, expected to FAIL until fixed): the __Host-sedra_login browser binding can
 * be planted for ANY state id. GET /authorize/resume?s=<id> (and GET /authorize/consent?s=<id> without a session)
 * render the sign-in page, which adds <id> to the browser's login-binding cookie. An attacker first navigates the
 * victim's browser (top-level, e.g. window.open or a redirect) to /authorize/resume?s=<attacker's state>, then
 * auto-submits the Apple form_post with the attacker's ID token: the binding check passes and the victim's browser is
 * signed in to the attacker's Sedra account (login CSRF / session swap). The binding should be added only by the
 * request that created the authorization (GET /authorize), never by a page that merely names an existing state.
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "qa-authorize-"))
const outfile = path.join(outDir, "authorize.mjs")
await build({ entryPoints: [path.join(here, "../src/authorize.ts")], bundle: true, format: "esm", platform: "neutral", outfile, logLevel: "silent" })
const { authorizeHandler } = await import(pathToFileURL(outfile).href)

function kv() {
  const m = new Map()
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async (k) => { m.delete(k) } }
}
const cookieOf = (setCookie, name) => (setCookie.split(/,(?=\s*[A-Za-z_-]+=)/).map((c) => c.trim()).find((c) => c.startsWith(`${name}=`)) ?? "").split(";")[0]

test("a page that merely names an attacker's state id cannot bind that state to the victim's browser", async () => {
  const env = { OAUTH_KV: kv(), PUBLIC_URL: "https://mcp.sedra.one", ANON_DAILY_PER_IP: "100000", FOULAD_API_URL: "https://api.sedra.test", APPLE_SERVICES_ID: "one.sedra.web", SESSION_ENCRYPTION_KEY: "k".repeat(40) }
  const s = "attackerstate0123456789abcdef"
  await env.OAUTH_KV.put(`authz:${s}`, JSON.stringify({ oauthReq: { clientId: "c", redirectUri: "https://evil.example/cb", scope: [] }, client: { name: null, client_id: "c", metadata_host: null, verified_domain: null, verified_platform: null, redirect_loopback: false }, csrf: "x".repeat(32), apple_nonce: "attacker-raw-nonce" }))
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith("/sedra/app/auth/apple")) return Response.json({ access_token: "acc_attacker", refresh_token: "fos_rt_attacker", expires_in: 900 })
    if (u.endsWith("/sedra/app/me")) return Response.json({ user: { id: "usr_attacker" } })
    return Response.json({ providers: [{ id: "apple" }], email: { available: true } })
  }
  // Step 1: the attacker's page navigates the victim's browser to the resume page of the attacker's authorization.
  const resume = await authorizeHandler.fetch(new Request(`https://mcp.sedra.one/authorize/resume?s=${s}`, { headers: { "sec-fetch-site": "cross-site" } }), env)
  const binding = cookieOf(resume.headers.get("set-cookie") ?? "", "__Host-sedra_login")
  // Step 2: auto-submitted Apple form_post with the attacker's ID token, from the same (victim's) browser.
  const res = await authorizeHandler.fetch(new Request("https://mcp.sedra.one/authorize/apple", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example", "sec-fetch-site": "cross-site", ...(binding ? { cookie: binding } : {}) },
    body: new URLSearchParams({ state: s, id_token: "attacker.apple.id-token" }),
  }), env)
  const cookies = res.headers.get("set-cookie") ?? ""
  assert.ok(!/__Host-sedra_sid=[A-Za-z0-9_-]{30,}/.test(cookies), `victim browser signed in to the attacker's account after a planted binding (resume set ${binding.slice(0, 40)}...; apple status ${res.status})`)
})
