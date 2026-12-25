mcp: independent security regression tests for the ChatGPT connection

- Tests only, no runtime change: OAuth/PKCE, token audience and refresh, DCR and CIMD validation, consent CSRF and clickjacking, tool-surface isolation and untrusted-content marking in the gateway; registry ratchets, cross-business isolation and approval enforcement in the backend. Open findings are recorded as todo or it.failing tests with ids MCP-SEC-01 to MCP-SEC-12.
