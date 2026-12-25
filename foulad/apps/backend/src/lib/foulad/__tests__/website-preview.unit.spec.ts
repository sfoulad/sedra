import { PREVIEW_MAX_BYTES, issueRenderToken, renderPage, verifyRenderToken, withoutToken } from "../website-preview"

const SECRET = "test-secret-at-least-16-chars"
const page = (body: string, status = 200) => jest.fn(async () => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } }))
const base = { address: "qa-shop", published: true, secret: SECRET, tenantId: "ten_1", source: "draft" as const, path: "/", locale: "en" as const }

describe("website preview render token", () => {
  const now = 1_800_000_000_000
  it("opens only its own business, for two minutes, and has the storefront's token shape", () => {
    const t = issueRenderToken(SECRET, "ten_1", now)
    expect(t).toMatch(/^rp_[A-Za-z0-9_-]{10,197}$/)
    expect(verifyRenderToken(SECRET, "ten_1", t, now + 60_000)).toBe(true)
    expect(verifyRenderToken(SECRET, "ten_2", t, now)).toBe(false)
    expect(verifyRenderToken("another-secret-of-16+", "ten_1", t, now)).toBe(false)
    expect(verifyRenderToken(undefined, "ten_1", t, now)).toBe(false)
    expect(verifyRenderToken(SECRET, "ten_1", t, now + 121_000)).toBe(false)
    expect(verifyRenderToken(SECRET, "ten_1", t.slice(0, -1) + (t.endsWith("A") ? "B" : "A"), now)).toBe(false)
    expect(verifyRenderToken(SECRET, "ten_1", `rp_${(now / 1000 + 9999).toString(36)}-${t.split("-").slice(1).join("-")}`, now)).toBe(false)
  })
})

describe("website preview page", () => {
  it("changes nothing but the render token, which never leaves Core", () => {
    const html = '<script>x()</script\t\n bar><scr<script>ipt><a href="/qa-shop/cart?preview=tok123">c</a>'
    expect(withoutToken(html, "tok123")).toBe(html.replace("tok123", ""))
    expect(withoutToken(html)).toBe(html)
  })

  it("reads the draft from the business's own address with a render token, without following redirects", async () => {
    const fetcher = page("<p>hi</p>")
    expect(await renderPage({ ...base, path: "/pages/about", locale: "ar", fetcher })).toEqual({ status: "ok", html: "<p>hi</p>" })
    const [url, init] = fetcher.mock.calls[0] as any
    const u = new URL(url)
    expect(u.origin + u.pathname).toBe("https://sedra.one/qa-shop/pages/about")
    expect(u.searchParams.get("lang")).toBe("ar")
    expect(verifyRenderToken(SECRET, "ten_1", u.searchParams.get("preview")!)).toBe(true)
    expect(init.redirect).toBe("manual")
    expect(init.headers).not.toHaveProperty("authorization")
  })

  it("reads the published page as any visitor does", async () => {
    const fetcher = page("<p>hi</p>")
    await renderPage({ ...base, source: "published", fetcher })
    expect(new URL((fetcher.mock.calls[0] as any)[0]).searchParams.has("preview")).toBe(false)
  })

  it("says why when there is no page", async () => {
    const fetcher = page("x", 301)
    const why = async (o: Partial<Parameters<typeof renderPage>[0]>) => (await renderPage({ ...base, fetcher, ...o }) as any).reason
    expect(await why({ address: null })).toBe("no_address")
    expect(await why({ source: "published", published: false })).toBe("never_published")
    for (const path of ["/cart", "/checkout", "/account", "/pages/../account", "//evil.test"]) expect(await why({ path })).toBe("not_served")
    expect(fetcher).not.toHaveBeenCalled()
    expect(await why({})).toBe("not_served")
    expect(await why({ fetcher: page("x".repeat(PREVIEW_MAX_BYTES + 1)) })).toBe("too_large")
  })
})
