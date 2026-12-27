/**
 * QA security re-review (defect demonstration, expected to FAIL until fixed): Sign in with Apple is not bound to
 * the browser that started the authorization.
 *
 * Google now needs the browser-bound __Host-sedra_gstate cookie, but /authorize/apple accepts any cross-site form
 * post carrying a state id and an Apple ID token whose nonce matches that state. An attacker opens /authorize
 * themselves (their own state and nonce), signs in with Apple, keeps the ID token from Apple's form_post, and makes a
 * victim's browser auto-submit it. The victim's browser then holds a gateway session for the ATTACKER's Sedra account
 * (login CSRF / session swap), and later connections from that browser are made under the attacker's account.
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
  return { get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v) }, delete: async (k) => { m.delete(k) }, _m: m }
}

test("an Apple ID token posted cross-site without the browser-bound state cookie does not sign the browser in", async () => {
  const env = { OAUTH_KV: kv(), PUBLIC_URL: "https://mcp.sedra.one", ANON_DAILY_PER_IP: "100000", FOULAD_API_URL: "https://api.sedra.test", APPLE_SERVICES_ID: "one.sedra.web" }
  // The attacker's own authorization: they loaded /authorize, so its state and Apple nonce exist.
  const s = "attackerstate0123456789abcdef"
  await env.OAUTH_KV.put(`authz:${s}`, JSON.stringify({ oauthReq: { clientId: "c", redirectUri: "https://evil.example/cb", scope: [] }, client: { name: null, client_id: "c", metadata_host: null, verified_domain: null, verified_platform: null, redirect_loopback: false }, csrf: "x".repeat(32), apple_nonce: "attacker-raw-nonce" }))
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.endsWith("/sedra/app/auth/apple")) return Response.json({ access_token: "acc_attacker", refresh_token: "fos_rt_attacker", expires_in: 900 })
    if (u.endsWith("/sedra/app/me")) return Response.json({ user: { id: "usr_attacker", email: "attacker@example.com" } })
    return Response.json({ providers: [{ id: "apple" }], email: { available: true } })
  }
  // The victim's browser, auto-submitting the attacker's page: cross-site, and no Sedra cookies at all.
  const res = await authorizeHandler.fetch(new Request("https://mcp.sedra.one/authorize/apple", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example", "sec-fetch-site": "cross-site" },
    body: new URLSearchParams({ state: s, id_token: "attacker.apple.id-token" }),
  }), env)
  const cookies = res.headers.get("set-cookie") ?? ""
  assert.ok(!/__Host-sedra_sid=[A-Za-z0-9_-]{30,}/.test(cookies), `victim browser was signed in to the attacker's account (status ${res.status}, set-cookie ${cookies.slice(0, 60)}...)`)
})
