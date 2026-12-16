/**
 * PREVIEW-ONLY sample content for the Sedra default theme (evidence screenshots and unit tests). Everything here is
 * fictional: sample product names, prices and generated pictures exist only so the theme can be seen with a catalogue.
 * None of it is part of the product: Core's drafts use the business's real data only (website-templates.ts), and the
 * presets (backend themes/presets.ts) carry no products, reviews or prices.
 *
 * The preset data is the backend's own (bundled from the source), so the fixture can never drift from Core.
 */
import path from "node:path"
import fs from "node:fs"
import os from "node:os"
import { fileURLToPath, pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = path.dirname(fileURLToPath(import.meta.url))
let presets
export async function corePresets() {
  if (presets) return presets
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sedra-presets-")), "presets.mjs")
  await build({ entryPoints: [path.join(here, "../../../backend/src/lib/foulad/themes/presets.ts")], bundle: true, format: "esm", platform: "neutral", outfile: out, logLevel: "error" })
  return (presets = await import(pathToFileURL(out).href))
}

export const SAMPLE = {
  retail: { store: ["Maison Haven", "ميزون هيفن"], items: [["Ceramic desk lamp", "مصباح مكتب سيراميك", 24], ["Linen throw", "غطاء كتان", 18.5], ["Glass carafe", "إبريق زجاجي", 9], ["Oak serving board", "لوح تقديم من البلوط", 14], ["Wool cushion", "وسادة صوف", 12.5], ["Brass planter", "إصيص نحاسي", 16], ["Canvas tote", "حقيبة قماش", 7.5], ["Soy candle set", "طقم شموع", 11]], cats: [["Home", "المنزل"], ["Kitchen", "المطبخ"], ["Gifts", "هدايا"], ["Lighting", "الإضاءة"]] },
  cafe: { store: ["Qahwa House", "بيت القهوة"], items: [["Flat white", "فلات وايت", 1.9], ["Cardamom latte", "لاتيه بالهيل", 2.2], ["Iced spanish latte", "سبانش لاتيه مثلج", 2.4], ["Butter croissant", "كرواسون زبدة", 1.4], ["Date and walnut cake", "كيك التمر والجوز", 2.1], ["Cold brew", "كولد برو", 2], ["Pistachio cookie", "كوكيز الفستق", 1.2], ["Mint lemonade", "ليمون بالنعناع", 1.8]], cats: [["Coffee", "قهوة"], ["Bakery", "مخبوزات"], ["Cold drinks", "مشروبات باردة"]] },
  beauty: { store: ["Lune Studio", "لون ستوديو"], items: [["Rose face oil", "زيت الورد للوجه", 14], ["Clay mask", "ماسك الطين", 9.5], ["Hand cream", "كريم اليدين", 6.5], ["Shampoo bar", "شامبو صلب", 5.5], ["Argan hair oil", "زيت الأرغان", 11], ["Body scrub", "مقشر الجسم", 8], ["Lip balm", "مرطب الشفاه", 3.5], ["Gift set", "طقم هدايا", 22]], cats: [["Skin", "البشرة"], ["Hair", "الشعر"], ["Body", "الجسم"]] },
  services: { store: ["Northline Advisory", "نورثلاين للاستشارات"], items: [["Planning workbook", "دفتر التخطيط", 12], ["Starter guide", "دليل المبتدئ", 6]], cats: [["Guides", "أدلة"], ["Tools", "أدوات"]] },
  fashion: { store: ["Atelier Nour", "أتيليه نور"], items: [["Linen shirt", "قميص كتان", 28], ["Wide trousers", "بنطال واسع", 32], ["Knit cardigan", "كارديجان صوف", 36], ["Cotton dress", "فستان قطن", 40], ["Leather belt", "حزام جلد", 16], ["Silk scarf", "وشاح حرير", 19], ["Canvas sneakers", "حذاء قماش", 30], ["Straw bag", "حقيبة قش", 24]], cats: [["Women", "نسائي"], ["Men", "رجالي"], ["Accessories", "إكسسوارات"]] },
}

/** A generated still-life "photo" (SVG) so the product grid can be judged with imagery; preview only. */
export function photoSvg(preset, n) {
  const tints = [["#efe9e1", "#d9cfc2"], ["#e4ebe8", "#c9d6d1"], ["#ebe4ea", "#d6c9d4"], ["#e6e9ef", "#ccd3e0"], ["#f0e8dc", "#e0d0b8"], ["#e8ece4", "#d0d9c6"]]
  const [bg, fl] = tints[n % tints.length]
  const hues = ["#3a3a3c", "#6b5e50", "#8a6f5a", "#4f6b65", "#7d5a66", "#51607a"]
  const c = hues[(n * 3 + 1) % hues.length], c2 = hues[(n * 5 + 2) % hues.length]
  const obj = {
    retail: [`<path d="M300 380h200l-14 360a40 40 0 0 1-40 38H354a40 40 0 0 1-40-38Z" fill="${c}"/><rect x="340" y="330" width="120" height="60" rx="14" fill="${c2}"/>`, `<rect x="250" y="440" width="300" height="300" rx="26" fill="${c}"/><rect x="250" y="440" width="300" height="70" rx="26" fill="${c2}"/>`, `<circle cx="400" cy="560" r="170" fill="${c}"/><rect x="380" y="330" width="40" height="120" rx="14" fill="${c2}"/>`],
    cafe: [`<path d="M270 470h260v120a110 110 0 0 1-110 110h-40a110 110 0 0 1-110-110Z" fill="${c}"/><path d="M530 500h26a44 44 0 0 1 0 88h-30" fill="none" stroke="${c}" stroke-width="22"/><ellipse cx="400" cy="472" rx="130" ry="22" fill="${c2}"/>`, `<circle cx="400" cy="560" r="190" fill="${c2}"/><circle cx="400" cy="560" r="130" fill="${c}"/>`],
    beauty: [`<rect x="330" y="400" width="140" height="330" rx="34" fill="${c}"/><rect x="360" y="340" width="80" height="80" rx="18" fill="${c2}"/>`, `<rect x="300" y="520" width="200" height="190" rx="40" fill="${c}"/><rect x="330" y="470" width="140" height="60" rx="20" fill="${c2}"/>`],
    fashion: [`<path d="M300 380l100-40 100 40 60 90-70 40-20-40v270H330V470l-20 40-70-40Z" fill="${c}"/>`, `<path d="M320 360h160l40 380H280Z" fill="${c}"/><rect x="320" y="360" width="160" height="40" fill="${c2}"/>`],
    services: [`<rect x="260" y="420" width="280" height="300" rx="26" fill="${c}"/><rect x="290" y="460" width="220" height="30" rx="10" fill="${c2}"/>`],
  }
  const list = obj[preset] ?? obj.retail
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 1000"><defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${bg}"/><stop offset="1" stop-color="${fl}"/></linearGradient></defs><rect width="800" height="1000" fill="url(#g)"/><ellipse cx="400" cy="760" rx="230" ry="26" fill="#000" opacity=".12"/>${list[n % list.length]}</svg>`
}
