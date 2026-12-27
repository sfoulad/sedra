// The two safety properties of rehearse.sh: it only ever reaches a local database, and no .env file reaches Medusa.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const here = path.dirname(fileURLToPath(import.meta.url))
const run = (cmd, args, env) => spawnSync(cmd, args, { encoding: "utf8", env: { PATH: process.env.PATH, ...env } })

test("rehearse.sh refuses any database URL that could leave this machine", () => {
  for (const url of [
    "postgres://u:p@db.example.com:5432/x",
    "postgres://u:p@localhost/db?host=db.example.com",
    "postgres://u:p@localhost/db?hostaddr=203.0.113.7",
    "postgres://u:p@127.0.0.1/db?",
    "postgres://u:p@localhost/db#x",
    "postgres://localhost@db.example.com/x",
    "postgres://u:p@localhost,db.example.com/x",
    "mysql://u:p@localhost/x",
    "not a url",
  ]) {
    const r = run("bash", [path.join(here, "rehearse.sh")], { DATABASE_URL: url })
    assert.equal(r.status, 1, url)
    assert.match(r.stderr, /only a local database is allowed/, url)
  }
})

test("a local URL is rebuilt so that libpq and node read the same host", () => {
  const r = run("node", [path.join(here, "local-url.mjs"), "postgres://a@b.example.com@localhost:5432/db"])
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout.trim(), "postgres://a%40b.example.com@localhost:5432/db")
})

test("the isolated backend holds the source and no .env file", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "isolate-"))
  const src = path.join(root, "backend")
  const dest = path.join(root, "copy")
  try {
    for (const f of [".env", ".env.development", ".env.production", "src/.env", "medusa-config.ts", "src/index.ts", "node_modules/m.js"]) {
      fs.mkdirSync(path.dirname(path.join(src, f)), { recursive: true })
      fs.writeFileSync(path.join(src, f), "REDIS_URL=redis://live\n")
    }
    const r = run("bash", [path.join(here, "isolate-backend.sh"), src, dest])
    assert.equal(r.status, 0, r.stderr)
    const found = fs.readdirSync(dest, { recursive: true }).map(String).filter((f) => path.basename(f).startsWith(".env"))
    assert.deepEqual(found, [])
    assert.ok(fs.existsSync(path.join(dest, "medusa-config.ts")) && fs.existsSync(path.join(dest, "src/index.ts")))
    assert.ok(fs.lstatSync(path.join(dest, "node_modules")).isSymbolicLink())
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
