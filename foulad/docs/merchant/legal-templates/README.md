# Legal page templates (English and Arabic)

Editable starting points for four storefront pages that a Sedra business website can publish:

| File | Slug | Page | Storefront URL |
| --- | --- | --- | --- |
| `terms.json` | `terms` | Terms and Conditions / الشروط والأحكام | `/pages/terms` |
| `privacy.json` | `privacy` | Privacy Policy / سياسة الخصوصية | `/pages/privacy` |
| `returns-refunds.json` | `returns-refunds` | Returns and Refunds Policy / سياسة الإرجاع والاسترداد | `/pages/returns-refunds` |
| `delivery.json` | `delivery` | Delivery Policy / سياسة التوصيل | `/pages/delivery` |

`pages-bundle.json` holds all four as `{ "pages": [...] }`.

> **These are templates, not legal advice.** They describe how a Sedra store works today (a signed-in Sedra customer account is required to order, with mobile number, Apple or Google and no guest checkout, which is prohibited on all of Sedra (owner decision 2026-12-04); orders that staff take in person or by phone are identified by the phone number or email the customer gives them;
> cash on delivery or cash at pickup, merchant-defined delivery and pickup options with fees
> shown at checkout, refunds of cash payments by the merchant). Every business must fill in its own facts and
> have the final English and Arabic texts reviewed by a qualified adviser in the Kingdom of Bahrain before
> publishing. Do not copy this note into the pages.

## What the templates assume

- The business is the seller and the data controller for its order data; Sedra is the platform provider that
  processes order data on the business's behalf.
- Payment today: cash on delivery and cash at pickup (and any other offline method the business enables, shown at
  checkout). Online card or BENEFIT payment is described only as "when available". If the business has not enabled
  online payment, keep that wording; if it never will, remove those sentences.
- Prices are in BHD. VAT is charged only if the business is VAT-registered, and it is shown at checkout.
- Privacy refers generally to the Personal Data Protection Law (Law No. 30 of 2018); returns refer generally to
  the Consumer Protection Law (Law No. 35 of 2012). No article numbers are cited.

Each file is one valid `pages[]` entry for the website configuration: `slug`, `title` `{en, ar}`, `seo`, and
`sections` (mostly `text` sections, each body under 5000 characters; the Terms page also has a `cta_band` that
links to `/pages/returns-refunds`). Section ids are added automatically when the draft is saved.

## Business profile tokens (filled in automatically)

The seller's identity comes from the business profile in the Sedra app (Business profile; `business.profile.get`),
the single source of truth also used by the storefront footer and contact details. These tokens are resolved each
time the page is shown (preview and live), so a change to the profile appears on every page without editing it.
English texts use the English value (else the Arabic one), Arabic texts the Arabic value (else the English one).
A token whose profile field is still empty stays visible as written: complete the profile before publishing.

| Token | Pages | Filled from the business profile |
| --- | --- | --- |
| `{{legal_name}}` | all | Legal name (verified once business verification is complete). |
| `{{trading_name}}` | all | Trading name (else the business name). |
| `{{cr_number}}` | terms, privacy | Commercial registration number (verified once business verification is complete). |
| `{{registered_address}}` | all | Registered address. |
| `{{contact_email}}` | all | Public contact email. |
| `{{contact_phone}}` | all | Public contact phone. |

Also available: `{{legal_entity_type}}`, `{{cr_branch}}`, `{{contact_whatsapp}}`, `{{contact_address}}`,
`{{opening_hours}}`. Tokens work in any website text (for example the footer text), never in links or image URLs.

## Placeholders

Replace every remaining placeholder in **both** languages. The same token is used in English and Arabic, so search for it.

| Placeholder | Pages | Fill with |
| --- | --- | --- |
| `[VAT NUMBER, if registered]` | terms | VAT registration number. If not VAT-registered, delete the whole "VAT registration number" sentence. |
| `[EFFECTIVE DATE]` | all | Date the page takes effect, for example 1 December 2026 / 1 ديسمبر 2026. |
| `[RETURN WINDOW DAYS]` | returns-refunds | Number of days to return a product, for example 7 or 14. |
| `[NON-RETURNABLE ITEMS]` | returns-refunds | Categories that cannot be returned, for example opened food, perishable items, personalised items, cosmetics once opened. Write "None" if there are none. |
| `[DAMAGE REPORT HOURS]` | returns-refunds | Hours the customer has to report damaged or wrong items, for example 48. |
| `[REFUND DAYS]` | returns-refunds | Days to make a refund after receiving the return, for example 7. |
| `[DELIVERY AREAS]` | terms, delivery | Areas you deliver to, for example "all governorates of Bahrain" / "جميع محافظات مملكة البحرين". Match the delivery options set up in Sedra. |
| `[DELIVERY TIMES]` | delivery | One or more sentences on delivery days and times, for example "Same day for orders before 2 pm, Saturday to Thursday." |
| `[PICKUP ADDRESS AND HOURS]` | terms, returns-refunds, delivery | Pickup point address and opening hours. If you do not offer pickup, remove the pickup sentences and the "Store pickup" section. |
| `[FAILED DELIVERY ATTEMPTS]` | delivery | Number of delivery attempts before cancelling, for example 2. |
| `[PICKUP HOLD DAYS]` | delivery | Days an order is held for pickup, for example 7. |
| `[RETENTION PERIOD]` | privacy | How long order records are kept, for example "5 years" / "خمس سنوات", in line with your accounting and tax obligations. |

**Arabic numbers:** after a day or hour number, the Arabic text uses the singular noun that follows 11 and above
(`يومًا`, `ساعة`). For 3 to 10 change it to the plural (`أيام`, `ساعات`), for example `خلال 7 أيام`; `خلال 48 ساعة`
is already correct. The failed-delivery sentence uses `محاولات` (3 to 10); for 2 write `بعد محاولتين`. Read each
Arabic sentence again after filling it in.

Also review anything the templates cannot know: whether you offer exchanges, who pays return collection costs,
whether delivery is free over a certain amount, and any product-specific rules.

## Applying the pages to a website draft

Pages are saved to the website **draft** only. Nothing reaches customers until the draft is published, and
publishing requested by an AI assistant creates an approval that a person approves in the Sedra app.

**Important:** `pages` and `navigation` are replaced as a whole when a draft is updated. Always start from the
current draft and append to its existing `pages` and `navigation.footer`, or you will remove the pages and links
the website already has. A website can have up to 30 pages, and slugs must be unique.

### In the Sedra app

1. Open the business's website editor and add a page for each template, using the slug from the table above.
2. Paste the English and Arabic title and the text sections, with your placeholders already replaced.
3. Preview the draft in both languages, then publish (or approve the publish request).

### Through Sedra MCP (or the capability API)

1. `website_get`: read the current draft and its `draft_revision`.
2. Fill in the placeholders in the template files.
3. `website_update_draft` with `patch: { "pages": [...existing pages, ...the four templates] }` and
   `if_revision` set to the `draft_revision`. Use `dry_run` first: it reports validation errors with their paths.
4. Add the footer links (below) in the same call or a second one, again starting from the existing navigation.
5. `website_preview_link`: check both languages on the preview.
6. `website_publish`: this creates an approval request; a person approves it in the Sedra app.

## Linking the pages from the storefront

The storefront serves every page at `/pages/<slug>`, but it does not link pages automatically. Link them with
the website's **footer navigation** (`navigation.footer`, up to 20 items; the header navigation also exists, up to
12 items). Each item is `{ label: {en, ar}, href }` with a relative path:

```json
{
  "navigation": {
    "header": [],
    "footer": [
      { "label": { "en": "Terms and Conditions", "ar": "الشروط والأحكام" }, "href": "/pages/terms" },
      { "label": { "en": "Privacy Policy", "ar": "سياسة الخصوصية" }, "href": "/pages/privacy" },
      { "label": { "en": "Returns and Refunds", "ar": "الإرجاع والاسترداد" }, "href": "/pages/returns-refunds" },
      { "label": { "en": "Delivery", "ar": "التوصيل" }, "href": "/pages/delivery" }
    ]
  }
}
```

Keep the existing `header` and `footer` items in the patch. Text sections are plain text: the paths written
inside the body text (for example `/pages/returns-refunds`) are not clickable, which is why the footer links matter.

## Validation

`apps/backend/src/lib/foulad/__tests__/legal-templates.unit.spec.ts` parses every template and the bundle with the
website configuration schema, checks that every placeholder appears in both languages and is listed here. Run it
after editing the templates:

```bash
cd apps/backend && TEST_TYPE=unit npx jest src/lib/foulad/__tests__/legal-templates.unit.spec.ts
```
