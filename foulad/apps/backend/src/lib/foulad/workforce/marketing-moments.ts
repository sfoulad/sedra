import type { L10n } from "./types"

/**
 * Noor's marketing playbook: the seasonal moments she prepares for, as a deterministic table. It does NOT hold dates. Dates,
 * names and the approximate/confirmed state always come from the Commerce Calendar (calendar/events.v1.json through
 * calendar.upcoming: Gregorian rules, nth-weekday rules and ICU Umm al-Qura for Hijri moments), so there is one source of
 * dates and a business's own calendar choices (hidden events, countries) are respected. This table adds only what the calendar
 * does not carry: a short bilingual greeting for the storefront announcement (90 characters at most, no claims, no prices) and a
 * plain checklist of what to prepare. Ramadan, Eid and every other Hijri date depend on the moon sighting and stay labelled
 * "approximate" until the calendar confirms them.
 */
export type Moment = {
  /** The calendar event key (calendar/events.v1.json). */
  key: string
  /** Storefront announcement when no pack or proposal supplies one (<= 90 characters each). */
  greeting: L10n
  /** What is worth preparing, in plain words (shown as the preview checklist). */
  prepare: L10n[]
}

const common: L10n[] = [
  { en: "A short announcement on the storefront", ar: "إعلان قصير في المتجر" },
  { en: "A handful of products that are in stock", ar: "عدد قليل من المنتجات المتوفرة في المخزون" },
]

export const MOMENTS: Moment[] = [
  { key: "bh_national_day", greeting: { en: "Celebrating Bahrain National Day with you", ar: "نحتفل معكم بالعيد الوطني البحريني" }, prepare: [...common, { en: "Red and white accents, kept light", ar: "لمسات حمراء وبيضاء خفيفة" }] },
  { key: "new_year", greeting: { en: "Happy New Year from all of us", ar: "كل عام وأنتم بخير" }, prepare: common },
  { key: "ramadan", greeting: { en: "Ramadan Kareem", ar: "رمضان كريم" }, prepare: [...common, { en: "Check opening hours and delivery times for the month", ar: "راجع ساعات العمل ومواعيد التوصيل للشهر" }] },
  { key: "gergaoon", greeting: { en: "Happy Gergaoon", ar: "قرقاعون مبارك" }, prepare: common },
  { key: "eid_al_fitr", greeting: { en: "Eid Mubarak from our family to yours", ar: "عيد مبارك وكل عام وأنتم بخير" }, prepare: [...common, { en: "Confirm the holiday opening hours", ar: "أكّد ساعات العمل في العطلة" }] },
  { key: "eid_al_adha", greeting: { en: "Eid Mubarak from our family to yours", ar: "عيد أضحى مبارك وكل عام وأنتم بخير" }, prepare: [...common, { en: "Confirm the holiday opening hours", ar: "أكّد ساعات العمل في العطلة" }] },
  { key: "hijri_new_year", greeting: { en: "A blessed Hijri New Year", ar: "رأس سنة هجرية مباركة" }, prepare: common },
  { key: "white_friday", greeting: { en: "White Friday picks are here", ar: "مختارات الجمعة البيضاء وصلت" }, prepare: [...common, { en: "Check stock for your best sellers first", ar: "تحقق من مخزون الأكثر مبيعًا أولًا" }] },
  { key: "back_to_school", greeting: { en: "Ready for back to school", ar: "استعدوا للعودة إلى المدارس" }, prepare: common },
  { key: "mothers_day", greeting: { en: "Happy Mother's Day", ar: "عيد أم سعيد" }, prepare: common },
  { key: "valentines_day", greeting: { en: "Gift ideas for Valentine's Day", ar: "أفكار هدايا لعيد الحب" }, prepare: common },
  { key: "singles_day", greeting: { en: "11.11 picks for you", ar: "مختارات ١١.١١ لكم" }, prepare: common },
]

export const momentOf = (eventKey: string) => MOMENTS.find((m) => m.key === eventKey) ?? null

/** True while the date may still move: tentative events and computed Hijri dates are never called confirmed. */
export const isApproximate = (item: { status?: string; confidence?: string }) => item.status === "tentative" || item.confidence === "computed" || item.confidence === "approximate"

export const APPROXIMATE_NOTE: L10n = {
  en: "Approximate: the date depends on the moon sighting or is not yet confirmed. Check it before you announce it.",
  ar: "تقريبي: يعتمد التاريخ على رؤية الهلال أو لم يُؤكَّد بعد. تحقق منه قبل الإعلان.",
}
