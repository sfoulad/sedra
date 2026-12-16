qa: journey coverage for refund proposals, storefront rendering and shopper sign-in; refund guard and Worker export fixes

- Core: `orders.refund` now refuses a refund larger than what is left of the captured payment, compared exactly in minor units (`refund_exceeds_remaining`). Before, a refund of 0.001 BHD beyond the paid amount executed, because Medusa's own guard tolerates sub-rounding overruns. No new endpoints; the refusal is a 409 conflict with a reason.
- Storefront: the Worker no longer exports a constant next to its default handler (`RELATED_LIMIT`), which `wrangler dev` rejects. A unit test pins that the entry only exports the handler.
- Tests: new `refund-proposals-acceptance.mjs` (13 checks, gateway-independent), `storefront-render-acceptance.mjs` (9 checks, real Worker and Chromium, local only) and an HTTP integration spec for shopper phone sign-in under the default sign-in-first policy. The approval clean-up helper now lists pending approvals per test business.
