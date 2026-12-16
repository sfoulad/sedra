/**
 * Business handles that can never be created, by any path (platform console, self-service onboarding, seed).
 *
 * qa-isolation-probe: negative isolation probes (Sedra-Apple, the e2e suites) name this handle instead of a real
 * business's handle. Because no business can ever hold it, a probe can never reach anyone's data, and a real
 * business's handle never appears in QA traffic.
 */
export const RESERVED_BUSINESS_HANDLES: ReadonlySet<string> = new Set(["qa-isolation-probe"])

export const isReservedBusinessHandle = (handle: unknown) => typeof handle === "string" && RESERVED_BUSINESS_HANDLES.has(handle.trim().toLowerCase())
