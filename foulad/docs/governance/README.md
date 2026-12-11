# Sedra governance

Owner-approved rules for every Sedra session and subagent. Recorded decisions live here and in the ADRs; nothing
critical lives only in a local checkout or a conversation ([continuity-policy.md](continuity-policy.md)).

| Document | What |
| --- | --- |
| [continuity-policy.md](continuity-policy.md) | GitHub as the single source of truth; recoverable without the Mac mini |
| [constitution.md](../constitution.md) | The permanent rules; §4 amended 2026-11-30 (ADR 0012) |
| [ADR 0012](../adr/0012-ai-inference-zero-additional-spend.md) | AI inference within included Claude credits; zero additional spending |
| [ADR 0013](../adr/0013-native-ai-execution-and-living-office.md) | Native AI execution (test businesses first); Living Office contract from Apple's skill |
| [ADR 0014](../adr/0014-credentials-ci-identity-and-safety-gates.md) | Protected production environments, CI identity, gitleaks, live payments off, sandbox-only test businesses, unpublished MCP direct sign-in docs |

Operating rules for agents (environments, ports, credentials handling) are internal and live in the private
contracts repository. The shared Agent Skills summarise these documents for agents; on any difference these
documents win.
