mcp gateway: standard `search` and `fetch` tools

- The gateway lists two read-only tools named `search` (input `query`) and `fetch` (input `id`) for deep-research and company-knowledge assistants, in place of the generic `knowledge_search` and `knowledge_fetch` tools, when the credential can use Core's `knowledge.search` and `knowledge.fetch`.
- Results follow the OpenAI deep-research contract: the result object is returned as `structuredContent` and as the same JSON string in one text item (no envelope, no text prefix; the untrusted-data marking is inside the data). Errors are MCP tool errors.
- The business is the call's `tenant`, else the one chosen with `select_business`, else the connection's only business; with several businesses and none chosen the call is refused. Nothing is searched across businesses. All authorization stays in Core. Additive; no existing tool changes.
