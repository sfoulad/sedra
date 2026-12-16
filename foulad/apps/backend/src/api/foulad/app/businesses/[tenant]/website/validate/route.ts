import { z } from "zod"
import { appRoute } from "../../../../_route"
import { runCap } from "../../../../_cap"

/**
 * POST …/website/validate { target?, patch, theme_id?, if_revision?, assisted_by? } (manager) — validates a proposed
 * draft change without saving anything (website.validate_draft; docs/contracts/apple-fm.md). Returns valid, issues
 * and warnings with JSON pointers, limits, normalized_patch, draft_revision and revision_matches.
 */
export const POST = appRoute({ limit: 60, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => runCap(req, ctx, "website.validate_draft", b))
