import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { StepResponse, WorkflowResponse, createStep, createWorkflow, transform, when } from "@medusajs/framework/workflows-sdk"
import type { WorkflowData } from "@medusajs/framework/workflows-sdk"
import { deleteCampaignsWorkflow, deletePromotionsWorkflow } from "@medusajs/medusa/core-flows"

type Input = { tenant_id: string; promotion_id: string; campaign_id: string | null }

const link = (tenant_id: string, promotion_id: string) => ({ foulad_tenant: { foulad_tenant_id: tenant_id }, [Modules.PROMOTION]: { promotion_id } })

/** Removes the tenant's ownership link; the compensation puts it back, so a later failure never leaves a promotion nobody can reach. */
const dismissTenantPromotionLinkStep = createStep(
  "foulad-dismiss-tenant-promotion-link",
  async (input: Input, { container }) => {
    await container.resolve(ContainerRegistrationKeys.LINK).dismiss(link(input.tenant_id, input.promotion_id))
    return new StepResponse(void 0, input)
  },
  async (input, { container }) => {
    if (!input) return
    await container.resolve(ContainerRegistrationKeys.LINK).create(link(input.tenant_id, input.promotion_id))
  }
)

/**
 * Deletes a promotion of one business together with its validity campaign and its tenant link as ONE workflow: Medusa's own
 * delete steps carry their compensation (restore), and the link step above does too, so a failure at any step rolls the
 * earlier ones back and the promotion is never left half deleted.
 */
export const deleteTenantPromotionWorkflow = createWorkflow("foulad-delete-tenant-promotion", (input: WorkflowData<Input>) => {
  dismissTenantPromotionLinkStep(input)
  deletePromotionsWorkflow.runAsStep({ input: { ids: transform({ input }, (d) => [d.input.promotion_id]) } })
  when({ input }, (d) => !!d.input.campaign_id).then(() => {
    deleteCampaignsWorkflow.runAsStep({ input: { ids: transform({ input }, (d) => [d.input.campaign_id as string]) } })
  })
  return new WorkflowResponse(void 0)
})
