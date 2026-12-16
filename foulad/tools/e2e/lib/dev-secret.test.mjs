import test from "node:test"
import assert from "node:assert/strict"
import { devSecret, signInHint } from "./dev-secret.mjs"

const LOCAL = "http://localhost:9000"
const REMOTE = "https://api.sedra.one"

test("DEV_AUTH_SECRET wins over FOULAD_DEV_AUTH_SECRET", () => {
  assert.equal(devSecret(LOCAL, { DEV_AUTH_SECRET: "a".repeat(40), FOULAD_DEV_AUTH_SECRET: "b".repeat(40) }), "a".repeat(40))
})

test("a local target falls back to the backend's FOULAD_DEV_AUTH_SECRET", () => {
  assert.equal(devSecret(LOCAL, { FOULAD_DEV_AUTH_SECRET: "b".repeat(40) }), "b".repeat(40))
  assert.equal(devSecret("http://127.0.0.1:9188", { FOULAD_DEV_AUTH_SECRET: "b".repeat(40) }), "b".repeat(40))
})

test("a remote target never receives the local development secret", () => {
  assert.throws(() => devSecret(REMOTE, { FOULAD_DEV_AUTH_SECRET: "b".repeat(40) }), /No developer sign-in secret/)
  assert.equal(devSecret(REMOTE, { DEV_AUTH_SECRET: "c".repeat(40) }), "c".repeat(40))
})

test("no secret fails early with the reason (not a silent 400 from a dropped field)", () => {
  assert.throws(() => devSecret(LOCAL, {}), /No developer sign-in secret/)
})

test("sign-in hints never contain a secret and name the cause", () => {
  assert.match(signInHint(401, { error: { message: "Invalid developer secret" } }), /same environment/)
  assert.match(signInHint(404, null), /FOULAD_DEV_AUTH_SECRET/)
  assert.equal(signInHint(200, null), "")
})

test("a secret is never sent to a host that only starts like a loopback address", () => {
  const env = { FOULAD_DEV_AUTH_SECRET: "b".repeat(40) }
  for (const base of ["http://localhost:x@evil.example/", "http://localhost.evil.example", "http://127.0.0.1.evil.example:9000", "https://evil.example/localhost", "not a url", ""]) {
    assert.throws(() => devSecret(base, env), /No developer sign-in secret/, base)
  }
  assert.equal(devSecret("http://[::1]:9000", env), "b".repeat(40))
  assert.equal(devSecret("http://127.0.0.1:9188", env), "b".repeat(40))
})
