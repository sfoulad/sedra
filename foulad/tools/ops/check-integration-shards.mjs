#!/usr/bin/env node
// Proves that the integration test shards of foulad-ci cover every spec exactly once, so no file can drop out silently.
// Jest's --shard assigns a file by the sha1 of its path relative to the root dir (deterministic, independent of the
// machine), then cuts the sorted list into contiguous slices; this checks the result with `jest --listTests`.
// It also bounds the size of a shard: one in-band Jest process runs a whole shard, and with --experimental-vm-modules every
// spec file leaves its vm context (about 180 MB of heap) reachable, so a shard of about 30 files exhausted the 6144 MB heap
// limit (exit 134). A shard above MAX_SPECS_PER_SHARD files fails here, before the slow job does; raise the shard count.
// Usage (from foulad/apps/backend, after npm ci): node ../../tools/ops/check-integration-shards.mjs [shardCount=8]
import { execFileSync } from "node:child_process"

const shardCount = Number(process.argv[2] ?? 8)
const MAX_SPECS_PER_SHARD = Number(process.env.MAX_SPECS_PER_SHARD ?? 20)
const env = { ...process.env, TEST_TYPE: "integration:http" }
const list = (...extra) =>
  execFileSync("node_modules/.bin/jest", ["--listTests", ...extra], { env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] })
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .sort()

const all = list()
if (!all.length) {
  console.error("No integration specs found: the jest testMatch for integration:http matched nothing.")
  process.exit(1)
}
const seen = new Map()
const problems = []
for (let i = 1; i <= shardCount; i++) {
  const files = list(`--shard=${i}/${shardCount}`)
  const again = list(`--shard=${i}/${shardCount}`)
  if (files.join("\n") !== again.join("\n")) problems.push(`shard ${i}/${shardCount} is not deterministic between two listings`)
  if (!files.length) problems.push(`shard ${i}/${shardCount} is empty`)
  console.log(`shard ${i}/${shardCount}: ${files.length} spec files`)
  if (files.length > MAX_SPECS_PER_SHARD) problems.push(`shard ${i}/${shardCount} has ${files.length} spec files, above the limit of ${MAX_SPECS_PER_SHARD} (heap grows with every spec file in one Jest process); raise the shard count`)
  for (const f of files) {
    if (seen.has(f)) problems.push(`${f} is in shard ${seen.get(f)} and shard ${i}`)
    seen.set(f, i)
  }
}
for (const f of all) if (!seen.has(f)) problems.push(`${f} is in no shard`)
for (const f of seen.keys()) if (!all.includes(f)) problems.push(`${f} is in a shard but not in the full list`)
if (problems.length) {
  console.error(problems.join("\n"))
  process.exit(1)
}
console.log(`OK: ${all.length} integration spec files, each in exactly one of ${shardCount} shards.`)
