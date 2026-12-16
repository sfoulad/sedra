import type { FC } from "hono/jsx"
import { logoPlan, type Appearance } from "./appearance"

/**
 * The store logo as an image, by appearance (appearance.ts). `logo-plate` marks a regular logo that sits on a dark
 * surface without a dark variant: the CSS puts it on a light plate in the dark appearance only (and, for "system", only
 * when the device is dark), so it stays visible. A text-only store name is drawn by the caller.
 */
export const LogoImg: FC<{ appearance: Appearance; logo?: string | null; logoDark?: string | null; followsBg: boolean; alt: string; height?: string; cls?: string }> = ({ appearance, logo, logoDark, followsBg, alt, height, cls }) => {
  const p = logoPlan({ appearance, logo, logoDark, followsBg })
  if (p.kind === "none") return null
  if (p.kind === "picture") return <picture><source media="(prefers-color-scheme: dark)" srcset={p.dark} /><img src={p.src} alt={alt} {...(height ? { height } : {})} {...(cls ? { class: cls } : {})} /></picture>
  const c = [cls, p.plate ? "logo-plate" : ""].filter(Boolean).join(" ")
  return <img src={p.src} alt={alt} {...(height ? { height } : {})} {...(c ? { class: c } : {})} />
}
