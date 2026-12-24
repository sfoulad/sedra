import fs from "fs"
import path from "path"

/**
 * The class, code and reason that reach logs, diagnostics and 409 bodies come from code (error classes, driver codes, FouladError reasons),
 * never from request input. Static guard, applied to every .ts file under src (tests excluded):
 *  - the arguments of errorClass( / diagnosticLine( / stableError( / ownerlessAlert( must not contain a request member (req.body, req.params,
 *    req.query, req.headers, request.*), nor the route body variable `b.` / `body.`;
 *  - safe-error.ts itself must not read body, params or query, and may read `headers` only on the request-id line (sanitized to a short
 *    identifier and printed in its own field).
 */
const ROOT = path.resolve(__dirname, "../../..")
const CALLS = ["errorClass(", "diagnosticLine(", "stableError(", "ownerlessAlert("]
const MEMBER_INPUT = /\.\s*(body|params|query|headers|url|originalUrl)\b|\b(b|body)\s*\??\.\s*\w/
const REQUEST_INPUT = /\.\s*(body|params|query|headers|url|originalUrl)\b|\b(req|request|ctx)\b|\b(b|body)\s*\??\.\s*\w/

function walk(dir: string, out: string[] = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (!["__tests__", "node_modules"].includes(e.name)) walk(p, out) }
    else if (p.endsWith(".ts")) out.push(p)
  }
  return out
}

/** The argument text of every call of `name`, to its balanced closing parenthesis (declarations `function name(` are skipped). */
export function argsOf(src: string, name: string): string[] {
  const out: string[] = []
  let i = 0
  while ((i = src.indexOf(name, i)) !== -1) {
    const before = src.slice(Math.max(0, i - 20), i)
    const start = i + name.length
    i = start
    if (/function\s+$/.test(before) || /[A-Za-z0-9_]$/.test(before)) continue
    let depth = 1, j = start
    while (j < src.length && depth > 0) { if (src[j] === "(") depth++; else if (src[j] === ")") depth--; j++ }
    out.push(src.slice(start, j - 1))
  }
  return out
}

describe("class, code and reason are never derived from request input", () => {
  it("no call of errorClass, diagnosticLine, stableError or ownerlessAlert is fed from the request", () => {
    const offenders: string[] = []
    for (const f of walk(ROOT)) {
      const rel = path.relative(ROOT, f)
      if (rel === "lib/foulad/safe-error.ts") continue
      const src = fs.readFileSync(f, "utf8")
      // diagnosticLine receives the request object itself (it reads only the route and a sanitized request id, asserted below); every other call must not see it.
      for (const name of CALLS) for (const a of argsOf(src, name)) if ((name === "diagnosticLine(" ? MEMBER_INPUT : REQUEST_INPUT).test(a)) offenders.push(`${rel}: ${name}${a.slice(0, 80)}`)
    }
    expect(offenders).toEqual([])
  })
  it("safe-error.ts reads no body, params or query, and headers only for the sanitized request id", () => {
    const src = fs.readFileSync(path.join(ROOT, "lib/foulad/safe-error.ts"), "utf8")
    const code = src.split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*")).join("\n")
    expect(/\.(body|params|query)\b/.test(code)).toBe(false)
    const headerLines = code.split("\n").filter((l) => /headers/.test(l))
    expect(headerLines).toHaveLength(1)
    expect(headerLines[0]).toMatch(/const rid = .*replace\(\/\[\^A-Za-z0-9\._-\]\/g, ""\)\.slice\(0, 64\)/)
  })
  it("the scanner itself sees a request value in a call (self-check)", () => {
    expect(argsOf("x = errorClass(req.query.a) + stableError(e, 'r', 'm')", "errorClass(").some((a) => REQUEST_INPUT.test(a))).toBe(true)
    expect(argsOf("x = errorClass((req as any).query)", "errorClass(").some((a) => REQUEST_INPUT.test(a))).toBe(true)
    expect(argsOf("x = ownerlessAlert(c, 'tenant', id, t, 'n', errorClass(e))", "errorClass(").some((a) => REQUEST_INPUT.test(a))).toBe(false)
  })
})
