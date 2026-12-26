# MCP refresh token rotation and reuse detection (MCP-SEC-01)

Status: implemented in `apps/mcp-gateway` (`src/refresh-rotation.ts`, `src/claim.ts`, `src/consistent-kv.ts`,
`src/bearer-check.ts`). Risk R3 (auth, MCP/OAuth). The proposal in PR 471 (`docs/mcp-refresh-token-reuse.md` on its
branch) is superseded by this design: it checked at the token endpoint only, which cannot be atomic (see "Why not the
proposal as written").

## Problem
`@cloudflare/workers-oauth-provider` 1.4.0 accepts the current and the previous refresh token of a grant on every
request, forever, and each use re-arms the other. A stolen token keeps working for the 30 day grant and can lock the
real client out. Its refresh is also read, call Sedra, write: two simultaneous refreshes with one token both succeed and
leave two live token families (shown by the control test in `test/refresh-rotation.test.mjs`).

## Design
State lives in the connection's Durable Object (`kv:<connection>`, claim.ts), the only strongly consistent, serialized
store the gateway has. Workers KV cannot compare and set, so the gateway does not rely on it for this.

1. **Check** (`refreshGuard`, before the library, after the structural gate). One atomic object operation compares the
   presented token's SHA-256 id with the grant record and the rotation record `rt:<grant key>`
   (epoch, last rotation time, consumed ids, tickets):
   - current token: allowed, with a ticket for one rotation at the current epoch
   - previous token within 60 s of the rotation that replaced it, by the grant's own client: answered with that
     rotation's own response (replay), so no new token is made
   - a consumed token, or the previous token past 60 s: REUSE
   - client mismatch on the grace path: `invalid_grant`, nothing revoked
   - anything never issued: left to the library (`invalid_grant`), nothing revoked
   - object unreachable: 503 `temporarily_unavailable` (never allowed on a guess)
2. **Compare and set** at the library's write of the grant (same object, same step as the bookkeeping). A rotation
   (change of `refreshTokenId`) is accepted only with a ticket of the current epoch for the token it consumes; it
   spends the tickets, bumps the epoch, and moves the superseded ids to `consumed`. A refused write never reaches
   KV (`RotationConflict`); the loser of a race waits (up to 5 s) for the winner's response and is given it, or gets
   a retryable 503 (`withRotation`). The winning response is kept until the next rotation, encrypted with a key
   derived from the presented refresh token, client credentials, scope and resource, so storage alone cannot read it
   and a request that differs gets no tokens (`invalid_request`, nothing revoked). If it was never stored, a retry
   after 10 s and inside the window rotates once more.
3. **Revocation cannot be undone.** Writes to a deleted grant, or to a token of a deleted grant, are refused, and
   deleting a grant also ends all its stored access tokens in the same step. A refresh that was in flight during a
   revocation (RFC 7009, Sedra disconnect, reuse detection) ends with `invalid_grant` and leaves nothing live.
4. **Reuse** deletes the grant and its tokens in the object (which arms the existing signed release of the connection
   in Core, once), then cleans the KV copies best effort. Audit line `mcp_refresh_reuse_detected` with the connection
   id and the reason (`consumed`, `grace_expired`). Races are audited as `mcp_refresh_conflict`, grace client
   mismatches as `mcp_refresh_client_mismatch`. No line carries a token, token id or secret (asserted in tests).

Commit-at-write means a Sedra 503 or any library error leaves the token unconsumed, so a legitimate retry is not read
as reuse.

## Threat model
| Threat | Result |
|---|---|
| Stolen refresh token replayed after the client rotated | REUSE: family ended, owner sees the connection disconnected, attacker holds nothing |
| Thief rotates first, client then presents its (now previous) token | within 60 s both hold the same chain, and the second to rotate it outside the window is REUSE; after 60 s REUSE at once |
| Two simultaneous refreshes | both get the same response, one chain |
| Refresh racing a revocation or reuse detection | revocation wins, no token survives |
| Made-up token under a real grant | `invalid_grant`, nothing revoked (no denial of service lever) |
| Attacker with a stolen token deliberately triggers REUSE | the user must reconnect. Inherent to RFC 9700 4.14.2; requires holding a real token |

Scope only narrows on refresh (library `downscope`; tested). Access tokens of a revoked family die at once because
the object is read first (consistent-kv.ts) and tool calls are checked by Core with the Sedra credential on every call.

## Client compatibility (ChatGPT, Claude)
Both rotate on use and may retry a refresh after a timeout. The same request repeated within 60 s, after or during
the first, gets the same tokens, so it does not matter which response the client keeps (tested). The same token after
60 s ends the grant: the person reconnects. Behaviour of the real clients is UNVERIFIED here (no network); the 60 s
window follows the proposal.

## Residual risk
- Inside the 60 s window a thief replaying a just-rotated token, with the same client credentials and parameters, gets
  the tokens the client got; detection happens when one of them presents a token the other has already rotated.
- Grants issued before the object kept grants are imported from KV at their first refresh (KV may serve a copy up to
  60 s old for them); a legacy previous token has no rotation time, so it may rotate once, as it could before.
- Access tokens already issued live until expiry (1 h) unless the family is ended; they only reach tools through
  the Sedra credential, which Core refuses once the connection is released.

## Why not the proposal as written
A gate-time read followed by the library is check-then-act across a Sedra call; two requests both pass. The check
therefore only issues tickets, and the object's compare-and-set at the write decides.

## Cost and bindings
Two extra Durable Object requests per refresh (`refresh_check`, `replay_put`) plus small `rt:` writes; about one refresh an hour per
connection. No new binding, variable, dependency or Cloudflare change. The grace window (60 s) ticket lifetime
(120 s) and pending wait (10 s) are constants in `claim.ts`.

## Acceptance harnesses
`tools/e2e/mcp-acceptance.mjs` (O3), `mcp-oauth-acceptance.mjs` and `mcp-merchant-acceptance-production.mjs` replayed a
refresh token two generations old on their working grant and then kept using that grant. That relied on the defect
(a replayed superseded token leaving the family alive). They now replay on a dedicated grant (O3b, M6b) or as the last
use of the grant, and assert that the family is dead afterwards.

## Tests
`apps/mcp-gateway/test/refresh-rotation.test.mjs` (real library, real object class, real parallelism).
PR 458 holds `refresh reuse ... FINDING MCP-SEC-01` as a todo AND a test that pins the old behaviour (previous token
accepted again and again); after both merge the todo must be converted and the pinning test deleted, as its comment
says.
