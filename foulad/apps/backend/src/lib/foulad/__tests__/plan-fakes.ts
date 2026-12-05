/** A business module with no plans and no custom allowances: entitlements resolve to the built-in defaults. */
export const NO_PLANS = { listPlans: async () => [], listEntitlementOverrides: async () => [] }
export const BUSINESS_MODULE_KEY = "foulad_business"
