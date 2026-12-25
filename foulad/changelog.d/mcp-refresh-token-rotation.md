mcp-gateway: single-use refresh tokens with reuse detection (MCP-SEC-01)

- MCP gateway OAuth: a refresh token is now used once. Presenting a token that was already rotated out (or the previous
  token a second time, or after its 60 second retry window) ends the whole grant family (grant and every access token),
  releases the connection in Sedra, is audited (`mcp_refresh_reuse_detected`) and answers `invalid_grant`. Two
  simultaneous refreshes with the same token now produce exactly one success and one `invalid_grant`; a refresh that
  was in flight during a revocation can no longer bring the grant back. Clients that retry once after a lost response
  keep working. No contract change (token endpoint request and response shapes are unchanged); one extra Durable Object
  request per refresh. Design: `docs/mcp-refresh-token-rotation.md`.
