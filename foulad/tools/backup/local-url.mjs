#!/usr/bin/env node
// Prints DATABASE_URL rebuilt from its parsed parts, or fails unless it can only reach a Postgres on this machine.
// A query string is refused outright: ?host= or ?hostaddr= overrides the host in front of it.
let u
try {
  u = new URL(process.argv[2] ?? "")
} catch {
  console.error("DATABASE_URL is not a URL; refusing")
  process.exit(1)
}
const local = ["localhost", "127.0.0.1", "[::1]"]
if (!["postgres:", "postgresql:"].includes(u.protocol) || !local.includes(u.hostname) || u.href.includes("?") || u.href.includes("#")) {
  console.error("DATABASE_URL is not a plain local postgres URL (no query string or fragment); refusing")
  process.exit(1)
}
console.log(u.href)
