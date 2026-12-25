# MCP-SEC-01: refresh token reuse (proposal, not implemented)

Status: proposal for owner decision. Finding from the independent security review (#455): a rotated-out refresh token stays
valid and each use re-arms it, so a stolen token keeps working for the grant's lifetime (30 days) and can lock the legitimate
client out. Core revocation still ends a grant at its next refresh.

## What the library does (workers-oauth-provider 1.4.0, `oauth-provider.js` refresh handler)
- A grant keeps `refreshTokenId` (current) and `previousRefreshTokenId`. A refresh with either is accepted.
- On success the presented token's hash becomes `previousRefreshTokenId` and a new current token is issued. Presenting an old
  token therefore replaces the legitimate client's current token (it becomes unusable) and the attacker holds the new one.
- No rotation timestamp is stored, and the `tokenExchangeCallback` options do not say whether the presented token was current
  or previous, so the gateway callback cannot detect reuse today.
- The previous token is honoured on purpose: a client that lost the response of a rotation, or two parallel refreshes, must not be logged out.

## Upgrade is not a fix
Release notes of 1.4.1 (CIMD fetch hardening), 1.4.2 (cookie and transaction binding) and 1.5.0 (enterprise-managed
authorization, `onTokenIssued`, `replayStore` for ID-JAG assertions) mention no refresh reuse detection
(https://github.com/cloudflare/workers-oauth-provider/releases). A bump also needs the owner's dependency approval, and 1.4.2 needs an atomic cutover.

## Proposed gateway-side mitigation (needs approval; about 60 lines plus tests on the existing consistent-kv harness)
In `tokenEndpointGate` (already runs before the library on every `/token`), for `grant_type=refresh_token`:
1. Hash the presented token (the library's SHA-256 hex) and read `grant:<user>:<grant>` through the consistent KV wrapper.
2. If it equals `refreshTokenId`: allow, and record the rotation time in a small `rot:<grant>` key (one extra KV write per refresh, about one an hour per connection).
3. If it equals `previousRefreshTokenId` and `now - rot` is at most 60 seconds: allow (lost response, parallel refresh).
4. If it equals `previousRefreshTokenId` after the window: treat as reuse. Revoke the grant (`revokeGrant`), which also releases the Sedra connection as the callback does today, and answer `invalid_grant`. Owners are told through the existing connection notice.
Cost: one KV read per refresh (already done by the gate for the grant check), one write per refresh. Risk: a legitimate client that retries a lost rotation after more than a minute is disconnected and must reconnect (RFC 9700 section 4.14.2 accepts this trade).

Alternative: sender-constrained tokens (DPoP) are out of reach for ChatGPT and Claude clients today (UNVERIFIED support).

## Related, same library: MCP-SEC-08
`redirect_uri` may be omitted at the token endpoint when the authorization request had one (RFC 6749 section 4.1.3). The check lives
inside the library; PKCE still binds the code to the client. Same decision route: gateway pre-check needs the stored authorization
request, which the gateway cannot read, so it stays with the library.
