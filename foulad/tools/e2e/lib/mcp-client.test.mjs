import test from "node:test"
import assert from "node:assert/strict"
import { assertLocalTargets } from "./mcp-client.mjs"

test("loopback targets are accepted", () => {
  assertLocalTargets("http://localhost:8790", "http://127.0.0.1:9188", "http://[::1]:9000")
})

test("production and look-alike hosts are refused", () => {
  for (const u of ["https://mcp.sedra.one", "https://api.sedra.one", "http://localhost.evil.example", "http://localhost:80@evil.example/", "http://127.0.0.1.evil.example", "not a url", ""]) {
    assert.throws(() => assertLocalTargets(u), /local stack only/, u)
  }
})
