/** Storefront-signed shopper IP: the signature Core verifies (lib/foulad/client-ip.ts verifiedStorefrontIp). */
import test from "node:test"
import assert from "node:assert/strict"
import { createHmac } from "node:crypto"
import { signedClientIpHeaders } from "../src/client-ip.ts"

const SECRET = "s".repeat(40)

test("signs storefront:<ip>.<ts> with HMAC-SHA256, base64url (what Core recomputes)", async () => {
  const h = await signedClientIpHeaders("203.0.113.77", SECRET, 1_800_000_000_000)
  assert.equal(h["x-sedra-client-ip"], "203.0.113.77")
  assert.equal(h["x-sedra-client-ip-ts"], "1800000000")
  assert.equal(h["x-sedra-client-ip-sig"], createHmac("sha256", SECRET).update("storefront:203.0.113.77.1800000000").digest("base64url"))
})

test("sends nothing without an IP or a long enough secret", async () => {
  assert.deepEqual(await signedClientIpHeaders(undefined, SECRET), {})
  assert.deepEqual(await signedClientIpHeaders("203.0.113.77", undefined), {})
  assert.deepEqual(await signedClientIpHeaders("203.0.113.77", "short"), {})
})
