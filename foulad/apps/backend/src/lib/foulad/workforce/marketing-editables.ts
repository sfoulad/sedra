/**
 * Text a person may rewrite before running one of Noor's prepared actions (merged into EDITABLE_FIELDS in actions.ts). Only these
 * top-level string fields of the stored input can be edited; ids, windows and every other field cannot. Website and campaign overlay
 * copy is nested, so it is edited in the draft itself, not here.
 */
type Def = { max: number; min: number; label: { en: string; ar: string }; required?: true; when_present?: true }
export const NOOR_EDITABLE: Record<string, Record<string, Def>> = {
  "catalog.products.update": {
    title: { min: 1, max: 200, label: { en: "Product name", ar: "اسم المنتج" } },
    // The Arabic name is never suggested (a translation would be invented): it is prepared empty and must be written by the person.
    title_ar: { min: 1, max: 200, required: true, when_present: true, label: { en: "Arabic product name", ar: "اسم المنتج بالعربية" } },
    description: { min: 10, max: 5000, label: { en: "Description (English)", ar: "الوصف (الإنجليزية)" } },
    description_ar: { min: 10, max: 5000, label: { en: "Description (Arabic)", ar: "الوصف (العربية)" } },
  },
  "campaigns.opportunities.convert": { title: { min: 1, max: 120, label: { en: "Campaign name", ar: "اسم الحملة" } } },
  "campaigns.create": { title: { min: 1, max: 120, label: { en: "Campaign name", ar: "اسم الحملة" } } },
}
