import { changedOnly, footerGrows, withoutAccepted } from "../website-content"

describe("existing content helpers", () => {
  const stored = { announcement: { en: "Hello" }, pages: [{ slug: "a", body: "x" }] }
  it("changedOnly drops what is identical to the stored content", () => {
    expect(changedOnly({ announcement: { en: "Hello" }, pages: [{ slug: "a", body: "x" }] }, [stored])).toEqual({})
    expect(changedOnly({ announcement: { en: "Hi" }, pages: [{ slug: "a", body: "x" }, { slug: "b" }] }, [stored])).toEqual({ announcement: { en: "Hi" }, pages: [{ slug: "b" }] })
    expect(changedOnly({ a: 1 }, [null, undefined])).toEqual({ a: 1 })
  })
  it("withoutAccepted keeps only strings that are not already stored", () => {
    expect(withoutAccepted({ a: "old", b: ["old", "new"], c: 1 }, new Set(["old"]))).toEqual({ b: ["new"], c: 1 })
  })
  it("footerGrows is true only when links are added", () => {
    const f = (...h: string[]) => ({ navigation: { footer: h.map((href) => ({ href })) } })
    expect(footerGrows(f("/a", "/b"), f("/a", "/b"))).toBe(false)
    expect(footerGrows(f("/a", "/b"), f("/b"))).toBe(false)
    expect(footerGrows(f("/a"), f("/a", "/b"))).toBe(true)
    expect(footerGrows(f("/a"), f("/c"))).toBe(true)
  })
})
