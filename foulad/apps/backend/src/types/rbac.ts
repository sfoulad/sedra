/**
 * RBAC resources Sedra guards on its own admin routes (authorize(...) in src/api/middlewares.ts). The routes are
 * also limited to platform administrators (platformAdminGuard), whatever the RBAC roles say.
 * - sedra_shopper_phone: shopper phone SMS controls and usage (ADR 0018).
 */
export const SEDRA_POLICY_RESOURCES = ["sedra_shopper_phone"] as const

declare module "@medusajs/types" {
  interface PolicyResourceRegistry {
    sedra_shopper_phone: "sedra_shopper_phone"
  }
}
