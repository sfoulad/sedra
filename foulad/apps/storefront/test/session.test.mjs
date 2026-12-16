/** D15 customer session in the browser: 30 days rolling, 90 days maximum; v2 tokens only (flag off: nothing changes). */
import test from "node:test"
import assert from "node:assert/strict"
import { SESSION_COOKIE_S, SESSION_MAX_S, ROLL_AFTER_S, cookieMaxAge, isV2Token, rollSession, sessionState, tokenClaims } from "../src/session.ts"

const DAY = 86400
const jwt = (c) => `h.${Buffer.from(JSON.stringify(c)).toString("base64url")}.s`
const NOW = 1_800_000_000
const v2 = (ageDays, authDays = ageDays) => jwt({ iat: NOW - ageDays * DAY, exp: NOW - ageDays * DAY + 30 * DAY, auth_time: NOW - authDays * DAY })
const old = (ageHours) => jwt({ iat: NOW - ageHours * 3600, exp: NOW - ageHours * 3600 + DAY, auth_time: NOW - ageHours * 3600 })

test("constants are the owner's numbers", () => {
  assert.equal(SESSION_COOKIE_S, 30 * DAY); assert.equal(SESSION_MAX_S, 90 * DAY); assert.equal(ROLL_AFTER_S, DAY)
})
test("claims are read for age only; garbage is null", () => {
  assert.deepEqual(tokenClaims(v2(1)), { iat: NOW - DAY, exp: NOW + 29 * DAY, auth_time: NOW - DAY })
  for (const t of [undefined, "", "abc", "a.b.c", "a.!!.c"]) assert.equal(tokenClaims(t), null)
})
test("cookie lifetime: 30 days for a v2 token, the earlier 14 days otherwise", () => {
  assert.equal(cookieMaxAge(v2(0)), 30 * DAY)
  assert.equal(cookieMaxAge(old(1)), 14 * DAY)
  assert.equal(cookieMaxAge("tok_test"), 14 * DAY)
  assert.equal(isV2Token(v2(0)), true); assert.equal(isV2Token(old(1)), false)
})
test("state: fresh within a day, roll after a day, over at 90 days from the real sign-in or at expiry", () => {
  assert.equal(sessionState(v2(0.5), NOW), "fresh")
  assert.equal(sessionState(v2(2), NOW), "roll")
  assert.equal(sessionState(v2(2, 89), NOW), "roll")
  assert.equal(sessionState(v2(2, 90), NOW), "over")
  assert.equal(sessionState(jwt({ iat: NOW - 31 * DAY, exp: NOW - DAY, auth_time: NOW - 31 * DAY }), NOW), "over")
})
test("flag off (a token that is not a v2 token): never rolled, never ended here; Core decides", () => {
  assert.equal(sessionState(old(30), NOW), "fresh")
  assert.equal(sessionState("tok_test", NOW), "fresh")
})
test("rollSession: keeps a fresh token, renews a due one, drops an over one, keeps the old token when Core cannot refresh, drops it on 401", async () => {
  let calls = 0
  const refresh = async () => { calls++; return "NEW" }
  assert.equal(await rollSession(v2(0.5), refresh, NOW), v2(0.5)); assert.equal(calls, 0)
  assert.equal(await rollSession(v2(2), refresh, NOW), "NEW"); assert.equal(calls, 1)
  assert.equal(await rollSession(v2(2, 95), refresh, NOW), null); assert.equal(calls, 1)
  const t = v2(2)
  assert.equal(await rollSession(t, async () => { throw Object.assign(new Error("x"), { status: 503 }) }, NOW), t)
  assert.equal(await rollSession(t, async () => { throw Object.assign(new Error("x"), { status: 401 }) }, NOW), null)
  assert.equal(await rollSession(t, async () => null, NOW), t)
})
