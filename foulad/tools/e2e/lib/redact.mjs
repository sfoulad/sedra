// Redactor for production QA workflow output (public GitHub Actions logs): foulad-production-acceptance.yml and
// foulad-production-qa-credentials.yml. Secrets, tokens and personal data are replaced before anything is printed,
// and lines that start with "::" are neutralised so output can never issue a workflow command.
//   node redact.mjs --log <file>      stdin -> stdout (+ the same redacted text appended to <file>)
//   node redact.mjs --file <in> <out> redact a file
//   node redact.mjs --scan <files..>  exit 1 if any file still contains secret material
import fs from "node:fs"
import readline from "node:readline"
const list = process.env.REDACT_LIST && fs.existsSync(process.env.REDACT_LIST) ? fs.readFileSync(process.env.REDACT_LIST, "utf8").split("\n") : []
const known = list.filter((v) => v.length >= 8).sort((a, b) => b.length - a.length)
const TEST_EMAIL = /@(?:[a-z0-9-]+\.)*(?:test|example|localhost|example\.com|example\.net|example\.org)$/i
const FICTIONAL = /^\+1[2-9]\d{2}55501\d{2}$/
const ID = /^[a-z]+_[0-9A-HJKMNP-TV-Z]{26}$/
const JWT = /eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}/g
const PREFIXED = /\b(?:fos|sdr)_[a-z]{2,4}_[\w-]{8,}/g
const KEYS = /("(?:[\w-]*token|[\w-]*secret|password|connect_code|test_code|code_verifier|authorization|cookie|api_key|key_hash|refresh)"\s*:\s*)"[^"]*"/gi
export function redact(s) {
  for (const v of known) s = s.split(v).join("[secret]")
  s = s.replace(JWT, "[jwt]").replace(PREFIXED, "[token]")
  s = s.replace(/(bearer\s+)[^\s"',;]+/gi, "$1[token]").replace(KEYS, '$1"[redacted]"')
  s = s.replace(/([?&](?:code|token|access_token|refresh_token|code_verifier|secret|s|csrf)=)[^&\s"'#]+/gi, "$1[redacted]")
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => (TEST_EMAIL.test(m) ? m : "[email]"))
  s = s.replace(/\+\d[\d\s-]{7,16}\d/g, (m) => (FICTIONAL.test(m.replace(/[\s-]/g, "")) ? m : "[phone]"))
  s = s.replace(/(?<![\w.+-])\d{8,15}(?![\w.])/g, (m) => (FICTIONAL.test(`+${m}`) ? m : "[number]")) // bare phone numbers
  s = s.replace(/("(?:code|otp|[\w-]*_code|[\w-]*_otp)"\s*:\s*)"(\d{4,10}|[A-Za-z0-9_-]{16,})"/gi, '$1"[redacted]"') // one-time codes; reason codes stay
  s = s.replace(/[A-Za-z0-9_-]{40,}/g, (m) => (ID.test(m) ? m : "[redacted-long]"))
  return s.startsWith("::") ? ` ${s}` : s // suite output must never issue workflow commands
}
const leaks = (s) => known.some((v) => s.includes(v)) || /eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,}|\b(?:fos|sdr)_[a-z]{2,4}_[\w-]{8,}/.test(s)
const [mode, ...args] = process.argv.slice(2)
if (mode === "--scan") {
  let bad = 0
  for (const f of args) if (leaks(fs.readFileSync(f, "utf8"))) { bad++; console.log(`leak scan: ${f} still contains secret material`) }
  process.exit(bad ? 1 : 0)
} else if (mode === "--file") {
  fs.writeFileSync(args[1], fs.readFileSync(args[0], "utf8").split("\n").map(redact).join("\n"), { mode: 0o600 })
} else {
  const log = mode === "--log" ? fs.openSync(args[0], "a", 0o600) : null
  for await (const line of readline.createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    // Runtime-derived tokens (sign-in access/refresh tokens, API credentials) are masked for the rest of the job.
    for (const t of new Set([...(line.match(JWT) ?? []), ...(line.match(PREFIXED) ?? [])])) process.stdout.write(`::add-mask::${t}\n`)
    const out = redact(line)
    process.stdout.write(out + "\n")
    if (log !== null) fs.writeSync(log, out + "\n")
  }
}
