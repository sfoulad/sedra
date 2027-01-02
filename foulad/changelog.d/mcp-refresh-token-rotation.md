mcp-gateway: single-use refresh tokens with reuse detection (MCP-SEC-01)

- MCP gateway OAuth: a refresh token is rotated once. Presenting a token that was already rotated out (or the previous
  token after its 60 second retry window) ends the whole grant family (grant and every access token), releases the
  connection in Sedra, is audited (`mcp_refresh_reuse_detected`) and answers `invalid_grant`. A retry inside the window,
  and simultaneous refreshes with the same token, are given one and the same response; a refresh that was in flight
  during a revocation can no longer bring the grant back. No contract change (token endpoint request and response shapes
  are unchanged); two extra Durable Object requests per refresh. Design: `docs/mcp-refresh-token-rotation.md`.
