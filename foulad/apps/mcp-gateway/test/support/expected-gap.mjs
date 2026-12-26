/**
 * Expected-gap test for an OPEN finding (node:test has no it.failing). It passes while the gap exists (fn's assertions
 * fail) and FAILS as soon as fn passes, telling the author to convert it into a normal regression test. `name` must
 * carry the finding id (MCP-SEC-nn). fn asserts the SECURE behaviour.
 */
export function gapTest(test, name, note, fn) {
  const id = (name.match(/MCP-SEC-\d+/) ?? ["MCP-SEC-??"])[0]
  test(`[open gap ${id}] ${name}`, async () => {
    let closed = false
    try { await fn() ; closed = true } catch { /* the secure behaviour is still absent: the gap is open */ }
    if (closed) throw new Error(`finding ${id} fixed: convert this expected-gap test into a normal test (use test(), drop gapTest). Was open because: ${note}`)
  })
}
