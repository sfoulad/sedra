# Specialist identity and name personalisation (Build 13)

Status: on branch `feat/specialist-identity`, not deployed. Release after #43 by the owner's process.

Owner decision **D14** (Living Workforce proposal, #47): name personalisation ships in Build 13, released standalone
and independent of AI. It is **not AI**: no model and no credits, on every plan including free, with no
entitlement or activation gate. Arabic names and short role titles are approved (**D15**).

This is carved out of the Living Office (PR #45, `living-office-contracts.md` §5.7 on that branch) and reuses its
pieces:
- the capability names `office.personalisation.get` and `office.personalisation.set`;
- the routes;
- the storage: the workspace settings `office` JSON in the business-memory module (included here unchanged from
  #45, migrations included);
- the personalisation options.

When #45 merges, its own copies of the personalisation capabilities and defaults must be removed in favour of
`lib/foulad/specialist-identity.ts` (merge note on #45).

## Specialists

| key | default_name en / ar | role en / ar |
| --- | --- | --- |
| manager | Khalid / خالد | Business Operations Manager / مدير العمليات |
| sales | Sara / سارة | Sales / المبيعات |
| finance | Zain / زين | Finance / المالية |
| inventory | Ali / علي | Operations & Inventory / العمليات والمخزون |
| marketing | Noor / نور | Marketing / التسويق |
| support | Maryam / مريم | Customer Support / دعم العملاء |

- Keys are permanent.
- `specialist_id` is stable per business and key: `spc_` + 26 chars of base32(sha256(`tenant_id:key`)).
- Personal names are customisable per business. Role titles are standardised and localised, and never
  merchant-editable.
- Default looks (`look:v1:…`) follow #47.
- Renaming never touches keys, roles, skills, permissions or assignment history.
- These are the permanent default identities (owner decision 2026-12-02). Routing, storage, filters and permissions
  use the key only, never a name or a role title.
- **Availability** (additive `availability` on every identity: `{ reachable: "24/7", visual_presence: "business_hours" | "always" }`):
  every specialist is reachable 24/7; only `manager` has `visual_presence: "business_hours"` (its VISUAL office
  presence follows the business's configured working hours; it still answers and works around the clock). Core has
  no structured working-hours setting yet (deferred to Build 17), so until then the manager is shown in the office
  24/7; free-text `opening_hours` is never parsed. All others
  are `always`. Core never emits an away, break or idle-presence state, and no random office activity.
  `workforce.specialists.status` `activity.state` (working, queued, attention, idle) describes real runs and open work
  only; it is not presence.

## API

`GET /sedra/app/businesses/{t}/office/personalisation[?lang=en|ar]` (viewer and above; `/foulad` alias).
- The language comes from `lang` or `Accept-Language` and defaults to English.
- It is readable by every channel, including MCP and API clients (scope `platform:read`), so every channel resolves
  names from Core.
- The result is marked untrusted content, because display names are merchant-authored.
- Writes are people-only.

```
{
  specialists: { [key]: { display_name?, palette? } },        // stored overrides (unchanged from #45)
  seasonal_decorations: boolean,
  options: { skin, hair, shirt, hair_style, accessory, display_name },
  keys: ["manager","sales","finance","inventory","marketing","support"],
  identities: [{
    key, specialist_id,
    role: { en, ar }, default_name: { en, ar },
    display_name: string | null,
    name: { resolved, en, ar },                                // display_name ?? default_name; resolved in the request language
    palette: { skin?, hair?, shirt?, hair_style?, accessory? } | null,
    default_appearance: "look:v1:…",
    customised: boolean
  }],
  revision: number
}
```

`POST` to the same path (manager and above, people only; send `Idempotency-Key`):

```
{ if_revision?: number, only_if_default?: boolean, seasonal_decorations?: boolean,
  specialists?: { [key]: { display_name?: string | null, palette?: {...} | null } | null } }
```

- **Display names** (same rules in Core and the apps; `checkDisplayName`):
  - well-formed Unicode (lone surrogates are refused);
  - normalised to NFC and trimmed before storing and comparing;
  - 1-24 user-perceived characters, counted as grapheme clusters, as iOS counts them;
  - at most 64 code points;
  - no control, format (including bidi controls and zero-width characters) or line/paragraph separator characters;
  - no invisible fillers (U+3164, U+115F, U+1160, U+FFA0, U+2800);
  - at least one letter or number;
  - at most 3 combining marks on one character. Fully vowel-marked Arabic passes; mark-only or "Zalgo" text does
    not.
  - Refusals are 400 `invalid_input`, with the reason (`malformed`, `too_short`, `too_long`,
    `control_or_format_character`, `invisible_character`, `no_letter_or_number`, `too_many_marks`).
- **Restore.** `display_name: null` restores one name; `{ key: null }` restores all defaults for that specialist.
- **Concurrency.** Pass `if_revision` from the last read; a stale value returns 409 `conflict` with `reason
  revision_mismatch` and `current_revision`. The store itself is a compare-and-set on the revision, so concurrent
  writers can never both succeed. `revision` increments on every write.
- **First write.** The first write for a business uses a race-safe insert on the unique index (`on conflict do
  nothing`). Of two simultaneous first writes, one wins and the other gets 409 `revision_mismatch`. No internal
  error text is ever returned.
- **Migration.** `only_if_default: true` is the one-time import of values the app stored locally.
  - Each field (`display_name`, `palette`) applies only where Core has no value for that field; the others are
    skipped.
  - Restores (null) are not allowed in this mode.
  - It is atomic per request, works with `if_revision`, and is audited with `source: app_migration`.
- **Response.** The GET shape plus `applied: [{ key, field }]` and
  `skipped: [{ key, field, reason: "core_customised" }]`.
- **No-op.** A request that changes nothing writes nothing: no audit row, and the revision is unchanged.

## Audit

Every change writes an audit entry (`office.personalisation.changed`) in the merchant's activity history. It records
who, the channel, the source (`merchant` or `app_migration`), the new revision, and per specialist the old → new
display name and whether the look changed. The pipeline's own audit of the call is kept too. No secrets.

## Where names are shown

`identitiesFor(container, tenantId, lang)` and `specialistIdentity(container, tenantId, key, lang)` resolve names.
On `foulad/main`, no existing channel shows specialist names yet: notifications have no `data.specialist`, and the
dashboard and MCP results have no names. Using the helpers in notifications, the feed and MCP is part of #45 and
Wave 1, so no new channel is built here.

## Rollback

- **Rollback is code-only:** redeploy the previous release. The `office` data stays in place and is simply unused.
- **Never run `db:rollback` of `foulad_business_memory` in production.** Its down migrations drop the `office` column
  and the tables, deleting the merchants' specialist names.

## Conditions for PR #45 when it rebases onto this

- Remove #45's own `office.personalisation.get` / `.set`; registering a capability twice fails at startup. Use
  `lib/foulad/specialist-identity.ts` and `capabilities/specialist-identity.ts`.
- Never reintroduce #45's old set handler: it rewrites the `office` JSON without `revision`, which would reset it.
- Never edit the three shipped business-memory migrations (`Migration20261129205916`, `Migration20261130062559`,
  `Migration20261130090000`). New schema changes go in new migrations.
- Keep exactly one `./src/modules/business-memory` entry in `medusa-config.ts`.
