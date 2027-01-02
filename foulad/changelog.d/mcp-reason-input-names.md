mcp: capability reason inputs are passed through the gateway

- Capabilities whose input has a key named like one of the gateway's own arguments (`reason`, and `dry_run` on one import) now
  declare how it is carried: an alias for the key (`inputAliases`, published as `input_aliases` in the capability descriptor) or a
  gateway-carried key (`gateway_inputs`). The MCP tools offer the specific names (for example `cancellation_reason`,
  `reversal_reason`, `archive_reason`); Core renames them to the existing key before validation on every channel. The existing
  keys stay accepted everywhere, so Sedra Apple, the admin channel and the app routes are unchanged. Additive.
- The request reason (shown to the approver) and the reason kept with a record are separate; neither fills the other. Sending an
  alias and its key with different values is refused with `invalid_input` / `input_alias_conflict`.
- Tests: every capability offered over MCP is checked against the gateway's argument handling (reserved names, required keys,
  property sets), with a table of the affected capabilities and a schema check for the connector clients. The exception list in
  `mcp-reserved-input-keys` is now empty.
- Deploy Core before the gateway: a gateway that offers the new names needs a Core that accepts them.
