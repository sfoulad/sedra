/** D15 criterion 8, storefront side: Core's EN/AR explanation survives one redirect and is shown in the shopper's language. */
import test from "node:test"
import assert from "node:assert/strict"
import { RECONFIRM_REASONS, reconfirmCookie, reconfirmNotice } from "../src/reconfirm.ts"

const error = { details: { reason: "total_changed" }, user_message: { en: "Your order total changed from BHD 13.200 to BHD 14.300. You have not been charged.", ar: "تغيّر إجمالي طلبك من ١٣.٢٠٠ د.ب. إلى ١٤.٣٠٠ د.ب. لم يتم خصم أي مبلغ منك." } }

test("the reasons that force reconfirmation", () => {
  assert.deepEqual([...RECONFIRM_REASONS].sort(), ["confirmation_required", "payment_amount_changed", "stock_changed", "total_changed"])
})
test("round trip in both languages, Arabic included", () => {
  const c = reconfirmCookie(error)
  assert.equal(reconfirmNotice(c, "en"), error.user_message.en)
  assert.equal(reconfirmNotice(c, "ar"), error.user_message.ar)
})
test("absent, garbled or empty cookies show nothing; text is length-limited", () => {
  assert.equal(reconfirmNotice(undefined, "en"), null)
  assert.equal(reconfirmNotice("!!!", "en"), null)
  assert.equal(reconfirmNotice(reconfirmCookie({}), "en"), null)
  assert.ok(reconfirmNotice(reconfirmCookie({ user_message: { en: "x".repeat(5000), ar: "y" } }), "en").length <= 600)
})
