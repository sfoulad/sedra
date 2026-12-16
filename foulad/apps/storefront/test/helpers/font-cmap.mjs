/** Minimal TrueType cmap reader (formats 4 and 12): which code points does a font file draw? */
import { readFileSync } from "node:fs"

export function codePoints(file) {
  const b = readFileSync(file)
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength)
  const n = dv.getUint16(4)
  let cmap = -1
  for (let i = 0; i < n; i++) if (b.toString("latin1", 12 + i * 16, 16 + i * 16) === "cmap") cmap = dv.getUint32(12 + i * 16 + 8)
  if (cmap < 0) throw new Error("no cmap table")
  const set = new Set()
  const subs = dv.getUint16(cmap + 2)
  for (let i = 0; i < subs; i++) {
    const off = cmap + dv.getUint32(cmap + 4 + i * 8 + 4)
    const fmt = dv.getUint16(off)
    if (fmt === 4) {
      const segX2 = dv.getUint16(off + 6), ends = off + 14, starts = ends + segX2 + 2
      for (let s = 0; s < segX2 / 2; s++) for (let c = dv.getUint16(starts + s * 2); c <= dv.getUint16(ends + s * 2) && c !== 0xffff; c++) set.add(c)
    } else if (fmt === 12) {
      const groups = dv.getUint32(off + 12)
      for (let g = 0; g < groups; g++) { const o = off + 16 + g * 12; for (let c = dv.getUint32(o); c <= dv.getUint32(o + 4); c++) set.add(c) }
    }
  }
  return set
}
