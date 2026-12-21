/**
 * Why an approved operation failed (for example a gateway that declined a refund), read from the redacted result stored
 * on the approval request. Only the error code and message are returned (bounded), nothing else of the result.
 */
export const failureOf = (result: any): { code: string | null; message: string | null } => ({
  code: typeof result?.error?.code === "string" ? result.error.code.slice(0, 60) : null,
  message: typeof result?.error?.message === "string" ? result.error.message.slice(0, 300) : null,
})
