/**
 * Redirect targets that come from the request (`?next=`, a form's `next` or `back`) must stay on this site.
 *
 * Checking only "starts with / and not //" is not enough: browsers treat a backslash as a slash, and drop tabs
 * and newlines, so "/\host" or "/<tab>/host" leaves the site. This resolves the value against our own origin,
 * requires the same origin, and rejects anything a browser or proxy could read as another host.
 *
 * Returns a path (with query and fragment) under `base`, or `fallback` (by default `base`, else "/").
 * `base` is the path prefix the value must stay under, in the same URL space as `next` (for example "/account"
 * on the central account). Store routes pass "" because the address layer adds the store's prefix to every
 * redirect afterwards.
 */
export function safeLocalPath(next: unknown, origin: string, base = "", fallback?: string): string {
  const root = base.replace(/\/+$/, "")
  const fb = fallback ?? (root || "/")
  if (typeof next !== "string" || !next || next.length > 2048) return fb
  // Raw or percent-encoded backslashes and control characters (tab, CR, LF, NUL...).
  if (/[\\\u0000-\u001f\u007f]|%5c|%[01][0-9a-f]|%7f/i.test(next)) return fb
  // Must be an absolute path on this site: not "//host", not "/%2F/host" or "/%2F%2Fhost", not "https://".
  if (!next.startsWith("/") || next.startsWith("//") || /^\/%2f/i.test(next)) return fb
  let u: URL
  try {
    u = new URL(next, origin)
  } catch {
    return fb
  }
  if (u.origin !== new URL(origin).origin) return fb
  const path = u.pathname + u.search + u.hash
  // Dot segments can collapse into "//host" ("/.//host"): check the normalised result too.
  if (!path.startsWith("/") || path.startsWith("//") || /^\/%2f/i.test(path) || /[\\]|%5c/i.test(path)) return fb
  if (root && u.pathname !== root && !u.pathname.startsWith(root + "/")) return fb
  return path
}
