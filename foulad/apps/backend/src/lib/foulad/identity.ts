/**
 * Pluggable sign-in providers for Sedra accounts.
 *
 * A provider proves who a person is (Apple, Google, developer sign-in today). Everything after
 * that (account linking by verified email, sessions, refresh rotation, memberships, roles) is
 * provider-independent. To add a central identity / single sign-on provider later (any OpenID
 * Connect issuer), implement IdentityProvider, register it at startup and expose a sign-in
 * route that calls signInWith(). No other part of the platform needs to change.
 */
export type VerifiedIdentity = {
  /** Registered provider id, stored on the linked identity record. */
  provider: string
  /** Stable subject at the provider (never an email). */
  subject: string
  email: string | null
  /** Only provider-verified emails are used to link to an existing account. */
  emailVerified: boolean
  /**
   * Whether the provider is authoritative for `email`: it proves the person controls that address NOW, not only that
   * it was verified once. Only an authoritative email may link a new sign-in to an EXISTING account automatically;
   * otherwise the person links it from inside their signed-in account. Missing means not authoritative.
   */
  emailAuthoritative?: boolean
  privateRelay: boolean
  name?: string | null
  /** Developer-style sign-in only: which test credential proved it ("qa" is always restricted, see qa-auth.ts). */
  credential?: "dev" | "qa"
}

export interface IdentityProvider<Input = any> {
  id: string
  displayName: string
  /** Whether the provider is configured in this deployment. Disabled providers are hidden and rejected. */
  enabled(): boolean
  /** Shown to clients so they can render sign-in buttons. Development providers set this false. */
  public: boolean
  verify(input: Input): Promise<VerifiedIdentity>
}

const providers = new Map<string, IdentityProvider>()

export function registerIdentityProvider(p: IdentityProvider) {
  if (!/^[a-z][a-z0-9-]{1,31}$/.test(p.id)) throw new Error(`Invalid identity provider id: ${p.id}`)
  providers.set(p.id, p)
}

export function identityProvider(id: string): IdentityProvider | undefined {
  const p = providers.get(id)
  return p && p.enabled() ? p : undefined
}

export function listIdentityProviders() {
  return [...providers.values()].filter((p) => p.public && p.enabled()).map((p) => ({ id: p.id, name: p.displayName }))
}
