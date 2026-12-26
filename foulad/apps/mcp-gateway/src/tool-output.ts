import { UNTRUSTED_NOTICE } from "./tools.ts"

/**
 * One output schema for every Sedra tool: the Core invoke envelope (api.md). It is valid for every status (success,
 * dry_run, pending_approval, replayed, error) and for gateway-made results, because toToolResult normalises anything
 * else into it. `data` stays untyped on purpose: Core has no per-capability output schemas yet (docs/mcp-protocol.md).
 * Kept small: it is repeated on every tool in tools/list.
 */
export const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    // No enum: clients validate structuredContent against this schema, so a status Core adds later must not break every tool.
    status: { type: "string" },
    approval_id: { type: "string" },
    data: {},
    error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" }, user_message: { type: "object", properties: { en: { type: "string" }, ar: { type: "string" } } } }, required: ["code", "message"] },
    meta: { type: "object" },
  },
  required: ["ok", "status"],
} as const

type UserMessage = { en: string; ar: string }

/** A gateway-made error in the same shape Core uses: stable code, message, en/ar user_message. */
export function gatewayError(code: string, message: string, user_message: UserMessage, details?: Record<string, unknown>) {
  return { ok: false, status: "error" as const, error: { code, message, ...(details ? { details } : {}), user_message } }
}

export const GATEWAY_ERRORS = {
  rate_limited: () => gatewayError("rate_limited", "Too many tool calls; slow down.", { en: "Too many requests. Wait a moment and try again.", ar: "طلبات كثيرة جدًا. انتظر قليلًا ثم حاول مرة أخرى." }),
  not_found: (name: string) => gatewayError("not_found", `Unknown tool ${name}`, { en: "This tool does not exist or is not available to this connection.", ar: "هذه الأداة غير موجودة أو غير متاحة لهذا الاتصال." }),
  // Same code and message Core's pipeline gives ("forbidden", "This operation is reserved for signed-in humans"); the acceptance suite pins it.
  human_only: () => gatewayError("forbidden", "This operation is reserved for signed-in humans", { en: "This is done by a person in the Sedra app, not by an assistant.", ar: "يقوم بهذا الإجراء شخص في تطبيق Sedra وليس المساعد." }, { reason: "human_only" }),
  invalid_input: (message: string) => gatewayError("invalid_input", message, { en: "The request was not valid. Check the fields and try again.", ar: "الطلب غير صالح. تحقق من الحقول وحاول مرة أخرى." }),
  view_only: () => gatewayError("invalid_input", "This tool serves the Website Studio view. Use website_preview_link to see the page.", { en: "Your assistant cannot show the preview here. Ask for a private preview link instead.", ar: "لا يمكن لمساعدك عرض المعاينة هنا. اطلب رابط معاينة خاصًا." }, { reason: "view_only" }),
  result_too_large: (bytes: number, limit: number) =>
    gatewayError("result_too_large", `The result is ${bytes} bytes, over the ${limit} byte limit. Narrow the request (filters, a smaller limit or a cursor).`, { en: "The result is too large to return. Narrow the request.", ar: "النتيجة كبيرة جدًا. ضيّق الطلب." }, { bytes, limit }),
}

/** Hard ceiling on one READ result, in bytes of the JSON text. A larger read is refused whole, never silently cut; writes are never refused. */
export const MAX_RESULT_BYTES = 256 * 1024

/**
 * Builds the MCP tool result. structuredContent always satisfies OUTPUT_SCHEMA: a value that is not an envelope (an
 * upstream surprise) becomes a structured upstream_error. The untrusted-content notice is in the text AND in
 * structuredContent.meta (clients that read only structuredContent still see it). Rows are never dropped here: Core owns
 * pagination (cursor, has_more); the gateway only refuses an over-limit result with an explicit error.
 */
export function toToolResult(result: any, untrusted: boolean, opts: { maxBytes?: number; enforceLimit?: boolean } = {}) {
  let env: any = result
  if (!env || typeof env !== "object" || typeof env.ok !== "boolean" || typeof env.status !== "string") {
    env = gatewayError("upstream_error", "Sedra returned an unexpected response", { en: "Sedra returned an unexpected response. Try again later.", ar: "أعاد Sedra استجابة غير متوقعة. حاول لاحقًا." })
  }
  if (untrusted) env = { ...env, meta: { ...(env.meta ?? {}), untrusted_content: true, notice: env.meta?.notice ?? UNTRUSTED_NOTICE } }
  let text = JSON.stringify(env)
  const limit = opts.maxBytes ?? MAX_RESULT_BYTES
  const bytes = new TextEncoder().encode(text).length
  // Only reads are ever refused for size: a write (or a pending approval) that already happened must be reported as it is.
  if (opts.enforceLimit && bytes > limit) {
    env = GATEWAY_ERRORS.result_too_large(bytes, limit)
    text = JSON.stringify(env)
  }
  return {
    content: [{ type: "text" as const, text: untrusted && env.ok ? `${UNTRUSTED_NOTICE}\n\n${text}` : text }],
    structuredContent: env,
    isError: !env.ok,
  }
}
