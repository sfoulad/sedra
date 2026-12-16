/**
 * Digit system of customer- and merchant-facing Arabic text that Core generates (owner decision: Western digits are the
 * default). `tenant.settings.numerals`: "arab" selects Arabic-Indic digits; anything else (unset, "latin", unknown) is
 * Western (ASCII). English text always uses Western digits. Only digits change: the decimal separator stays an ASCII "."
 * and the number of decimals is the currency's (BHD 3), so the same figure reads identically in both systems.
 */
export type Numerals = "arab" | "latin"
export const DEFAULT_NUMERALS: Numerals = "latin"

/** The business's numerals setting from its tenant row (settings may be an object or a JSON string). */
export function numeralsOfTenant(tenant: { settings?: unknown; numerals?: unknown } | null | undefined): Numerals {
  let s: any = tenant?.settings
  if (typeof s === "string") { try { s = JSON.parse(s) } catch { s = null } }
  const v = s?.numerals ?? tenant?.numerals
  return v === "arab" ? "arab" : DEFAULT_NUMERALS
}

/** Arabic-Indic digits only when `numerals` is "arab"; otherwise the text is returned unchanged (ASCII). */
export const withNumerals = (s: string, numerals: Numerals = DEFAULT_NUMERALS) =>
  numerals === "arab" ? s.replace(/\d/g, (d) => "٠١٢٣٤٥٦٧٨٩"[Number(d)]) : s
