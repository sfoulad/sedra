/**
 * Fail-closed gate (owner directive 2026-12-23, PR A). The supersession flow in supersede.ts is not crash safe (a kill between the claim and the replacement
 * insert leaves the original marked superseded with no replacement), so the whole action, dry run and execute alike, is OFF unless the platform sets
 * SEDRA_ERP_SUPERSEDE_BLOCKED_ENABLED to exactly "true". Anything else (unset, empty, "1", "TRUE", " true") keeps it off. Checked first in
 * supersedeBlockedEvent, which every entry point (capability preview and handler, app route, MCP) goes through, before any read or write.
 */
export const SUPERSEDE_BLOCKED_ENV = "SEDRA_ERP_SUPERSEDE_BLOCKED_ENABLED"
export const supersedeBlockedEnabled = (env: NodeJS.ProcessEnv = process.env) => env[SUPERSEDE_BLOCKED_ENV] === "true"
