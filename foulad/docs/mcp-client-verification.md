# MCP client verification (consent page)

Status: implemented in `apps/mcp-gateway` (`security.ts`, `client-attestation.ts`, `client-identity-view.ts`) and mirrored in
Core (`ai-authorization.ts`). Risk level R3 (OAuth and consent). Companion to [mcp-authorization.md](mcp-authorization.md).

## What "verified" asserts

The OAuth client making this authorization request is the one a platform publishes at a fixed client_id URL, and the
request returns to one of the redirect URIs that platform publishes. It does **not** say which app, workspace or account
inside that platform started the flow (two ChatGPT users share one client_id), and it is not an endorsement.

Verification is identity display only. It never changes scopes, access level, roles, which businesses the person may
connect, approval requirements or expiry. Nothing in `authorize.ts` branches on it except one thing: whether the
client_id is attested to Core (below). The consent page says so under a verified client, in English and Arabic.

## The rule

A client is verified only when all of these hold:

1. The OAuth library resolved the client through a Client ID Metadata Document (CIMD), not dynamic registration. A
   dynamically registered client (anyone can register one with any name and any redirect URI) is never verified.
2. The `client_id` is an exact key of `VERIFIED_CIMD_CLIENTS` (no trailing slash, query, other path or host).
3. The redirect URI of this authorization is an exact member of that entry's list (loopback entries pin scheme, host and
   path, any port, per RFC 8252).
4. For entries flagged `confirm` (ChatGPT): the gateway fetches the pinned URL itself and the document has
   `client_id` equal to the URL, a `redirect_uris` list that contains this redirect and contains nothing outside the pin,
   and no `client_secret`.

Any failure shows the existing warning ("Unverified app published at <host>"), unchanged. The confirm fetch fails closed.

## The confirm fetch (`client-attestation.ts`)

- Fetches only an exact pinned URL, never a client-supplied one, so private, link-local, IP, http and lookalike client_ids
  are never fetched at all (tests assert zero fetch calls). The OAuth library's own fetch of an arbitrary CIMD URL
  keeps its public-internet-only flag (`global_fetch_strictly_public`).
- `redirect: "manual"`; anything but HTTP 200 with `application/json` is a failure (so any 3xx is a failure).
- 5 s timeout; body read as a stream and refused above 5 KB (declared or streamed); `client_secret` refused.
- Cached per isolate: 5 minutes for a success, 60 seconds for a failure (negative cache), at most 32 entries.
- Why it exists: the library's fetch follows redirects and may serve a stored copy when the origin is down; verification
  must not rely on either. Claude's existing entries keep relying on the library plus the redirect pin (no behaviour
  change); a later change may add `confirm` to them.

## Attestation to Core

Core records a client as verified only for a call signed by the gateway (`x-sedra-client-cimd`, HMAC with
`MCP_GATEWAY_SHARED_SECRET`), and re-checks the same pin and redirect. The gateway now sends that attestation for a pinned
client_id only when its own verdict is verified, so a failed confirm fetch cannot be recorded as verified in Core. Core
does not branch any permission on `identity`, `verified_domain` or `verified_platform` (display and the connection list
only).

## What ChatGPT publishes (research, 2026-12-25)

- Auth guide, https://developers.openai.com/apps-sdk/build/auth (summarised by fetch, not read verbatim): CIMD preferred,
  ChatGPT uses an HTTPS document URL as client_id and skips registration; stable `https://chatgpt.com/oauth/client.json`
  for eligible servers, else `https://chatgpt.com/oauth/{callback_id}/client.json`; DCR still supported (once per
  connection); stable redirect `https://chatgpt.com/connector_platform_oauth_redirect` when the authorization server
  supports RFC 9207 issuer identification, else `https://chatgpt.com/connector/oauth/{callback_id}`; token auth `none`
  and `private_key_jwt` (JWKS at `/oauth/jwks.json` on the metadata origin). Also mentions an OpenAI-managed mTLS
  certificate and published egress IP ranges. A software statement is not covered.
- Changelog, https://developers.openai.com/plugins/changelog (entry dated 2026-08-21, "Stable OAuth callbacks and CIMD
  client IDs").
- The document itself, fetched from chatgpt.com on 2026-12-25 over TLS (`cache-control: public, max-age=300`):
  `client_id` = its URL, `client_name` "ChatGPT", `redirect_uris` = [`https://chatgpt.com/connector_platform_oauth_redirect`],
  `jwks_uri` `https://chatgpt.com/oauth/jwks.json`, `token_endpoint_auth_method` `private_key_jwt`.
- Community report (not official): https://community.openai.com/t/chatgpt-plugin-submission-cimd-json-is-missing-redirect-uri-needed/1397623
  shows the per-app document listing `https://chatgpt.com/connector/oauth/<id>`.
- This gateway advertises `authorization_response_iss_parameter_supported: true` (library metadata) and its
  protected-resource metadata names the same issuer for the bare and `/mcp` resources, so the stable forms apply.

Not verified: the redirect URIs for app review and developer mode (the docs read do not state them); whether a given live
connection uses the stable or the per-app client_id (the owner's screen showed "published at chatgpt.com", which is the
CIMD, unpinned case); the format and entropy of `{callback_id}`; RFC 9207, draft-ietf-oauth-client-id-metadata-document
and the MCP authorization spec were applied from the library's implementation and were not re-read from the IETF and
modelcontextprotocol.io pages for this change.

## Decisions

- Pinned: the stable client_id with the stable callback only. The per-app forms are not matched by a wildcard or pattern
  (a path pattern on a guess would verify any document served under it). If production shows ChatGPT using them, add exact
  entries, or a pattern that binds the id in the client_id to the id in the redirect, after owner review.
- Not verified: dynamic registration with the ChatGPT redirect. A DCR registration is unauthenticated, so it proves
  nothing about the registrant. The JWKS and `private_key_jwt` proof apply to the token endpoint and are not used here.
- Adding a platform: add an exact entry to both lists from the platform's published documentation, with `confirm: true`,
  and tests mirroring `test/client-verification.test.mjs`.

## Tests

- Gateway: `test/client-verification.test.mjs` (pin, spoofed name, spoofed domain, trailing slash, query, extra and
  mismatched redirects, fetch failure, 3xx, oversized, timeout, caches, SSRF-shaped ids with zero fetches, English and
  Arabic consent line, no scope change). Core: `ai-authorization.unit.spec.ts`.
