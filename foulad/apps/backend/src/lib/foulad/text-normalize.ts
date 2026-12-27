/** Text folding shared by search features (knowledge.search, memory.entries.search). */
/** Lower-case, Arabic-Indic digits to ASCII, diacritics and tatweel removed, alef/ya/ta-marbuta variants folded. */
export function normalizeText(v: unknown): string {
  return String(v ?? "")
    .normalize("NFKC")
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x6f0))
    .replace(/[\u064B-\u065F\u0670\u0640]/g, "")
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
}
