import crypto from "crypto"
import { FouladError } from "./errors"
import { isLocalDevelopment } from "./runtime-env"

/**
 * Envelope for merchant payment secrets: AES-256-GCM, a random 96-bit IV per value, and associated data
 * that binds the ciphertext to its business and account (a copied ciphertext cannot be reused elsewhere).
 *
 * The key never lives in the database:
 *   SEDRA_SECRETS_KEY      base64 of 32 random bytes (current key)
 *   SEDRA_SECRETS_KEY_ID   short id stored next to each ciphertext (default "k1")
 *   SEDRA_SECRETS_OLD_KEYS optional "id:base64,id:base64" kept only to decrypt during key rotation
 * Outside production a fixed development key (id "dev") is used when none is set; production refuses.
 */
type Key = { id: string; key: Buffer }

function parse(id: string, b64: string): Key {
  const key = Buffer.from(b64.trim(), "base64")
  if (key.length !== 32) throw new FouladError("internal", `Secret key ${id} must be 32 bytes (base64)`)
  return { id, key }
}

function keys(): { current: Key | null; all: Map<string, Key> } {
  const all = new Map<string, Key>()
  let current: Key | null = null
  if (process.env.SEDRA_SECRETS_KEY) {
    current = parse(process.env.SEDRA_SECRETS_KEY_ID || "k1", process.env.SEDRA_SECRETS_KEY)
  } else if (isLocalDevelopment()) {
    current = { id: "dev", key: crypto.createHash("sha256").update("sedra-development-only-secret-key").digest() }
  }
  if (current) all.set(current.id, current)
  for (const part of (process.env.SEDRA_SECRETS_OLD_KEYS || "").split(",").filter(Boolean)) {
    const [id, b64] = part.split(":")
    if (id && b64 && !all.has(id)) all.set(id, parse(id, b64))
  }
  return { current, all }
}

export const secretsConfigured = () => !!keys().current

export function seal(values: Record<string, string>, aad: string): { box: string; key_id: string } {
  const { current } = keys()
  if (!current) throw new FouladError("conflict", "Secure secret storage is not configured on this server", { reason: "secrets_not_configured" })
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv("aes-256-gcm", current.key, iv)
  c.setAAD(Buffer.from(aad))
  const ct = Buffer.concat([c.update(JSON.stringify(values), "utf8"), c.final()])
  const tag = c.getAuthTag()
  return { box: ["v1", iv.toString("base64"), tag.toString("base64"), ct.toString("base64")].join("."), key_id: current.id }
}

/** Server-side only (payment providers). Never call this to build an API response. */
export function open(box: string, keyId: string, aad: string): Record<string, string> {
  const k = keys().all.get(keyId)
  if (!k) throw new FouladError("internal", `Secret key ${keyId} is not available on this server`)
  const [v, iv, tag, ct] = box.split(".")
  if (v !== "v1") throw new FouladError("internal", "Unknown secret format")
  const d = crypto.createDecipheriv("aes-256-gcm", k.key, Buffer.from(iv, "base64"))
  d.setAAD(Buffer.from(aad))
  d.setAuthTag(Buffer.from(tag, "base64"))
  return JSON.parse(Buffer.concat([d.update(Buffer.from(ct, "base64")), d.final()]).toString("utf8"))
}

/**
 * Purpose-bound HMAC keys derived from the sealing keys (current first, then rotation keys), for server-side markers
 * that must be unforgeable by callers. The raw key never leaves this module and a derived key is never logged or returned.
 * Empty when no key is configured (production without SEDRA_SECRETS_KEY): callers must fail closed.
 */
export function derivedKeys(purpose: string): Buffer[] {
  const { current, all } = keys()
  const ordered = [...(current ? [current] : []), ...[...all.values()].filter((k) => k !== current)]
  return ordered.map((k) => crypto.createHmac("sha256", k.key).update(`sedra:derive:${purpose}`).digest())
}

/** A short one-way fingerprint so owners can tell which credential is stored without revealing any of it. */
export const fingerprintOf = (v: string) => crypto.createHash("sha256").update(v).digest("hex").slice(0, 8)
