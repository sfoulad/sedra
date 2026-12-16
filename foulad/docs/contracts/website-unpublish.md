# Website unpublish and republish: contract for Sedra Apple (Build 15)

Status: **Implemented on branch `feat/website-unpublish`, not deployed.** Build against it once Core announces the
deployed commit. Additive only: no existing field, route or MCP tool is removed or renamed.

A merchant can take the published website offline (a holiday, stock count, renovation) and bring it back exactly as
it was.

## Rules

- **What "offline" means.** The business's website shows a short, bilingual "temporarily closed" page with its name,
  logo and public contact details (WhatsApp, phone, email, opening hours from the published version). Its online
  store takes **no new orders or bookings**: payment start and cart completion are refused (`403`,
  `reason: website_unpublished`).
  - A cart whose payment was already authorized before the website went offline still becomes an order, so a
    customer is never charged without an order.
  - Not affected: vending machines, staff-made orders in the app (`orders.create`), and marketplaces that list the
    business's products (the marketplace's own website decides).
  - Customers can still sign in and see their orders (`/account`, `/order/...`).
- **Nothing is lost.** The published version, the draft (with unpublished edits) and the version history stay as they
  are. No version is created or removed.
- **Bring it back (republish):** the website shows exactly the last published version again. It does not create a
  version and does not publish the draft. Same plan checks as publishing (`403`, `feature: website_publishing`).
- **Publishing while offline:** a person's publish (or rollback) publishes the draft as a new version **and** brings
  the website back online. The `website.publish` preview says so (`brings_website_online: true`).
- **Scheduled publish:** taking the website offline voids a pending scheduled publish (`state: "void"`,
  `outcome.reason: "website_unpublished"`). While offline, scheduling is refused (`409 website_unpublished`). An
  offline website only comes back by a person's decision, never on a timer.
- **Who:** in the app, the **owner**, the same as publishing. AI assistants and integrations (MCP, Agent API) only
  create an approval request (`pending_approval`), shown with the existing kind `website_publish`; a manager or owner
  approves it in the app (`POST /sedra/app/approvals/{id}/decide`). Viewers and other businesses are refused.
- **Idempotent:** taking an offline website offline, or bringing a live one back, changes nothing (`changed: false`).
- **Audit:** every unpublish and republish is in the audit log (`website.unpublish`, `website.republish`), with dry
  runs and approval requests recorded separately.
- **Edge:** customers see the change within about 60 seconds (the store's site read is cached for at most 60 s, the
  same as for publishing).

## Endpoints

All under `/sedra/app/businesses/{t}/website`. Send `idempotency_key` (one UUID per user action). Errors use the
standard envelope with `error.details.reason`.

### `POST …/unpublish { note?, dry_run? }` (owner)

`note`: up to 200 characters, shown to the team in the notification. `dry_run: true` writes nothing:

```json
{ "dry_run": true, "preview": { "published_state": "live", "unpublished_at": null, "unpublished_by": null, "published_version": 4, "can_unpublish": true, "will_void_schedule_id": "wsch_…", "keeps": ["published_version", "draft", "versions"], "checkout": "closed_while_unpublished" } }
```

Response `200`:

```json
{ "published_state": "unpublished", "unpublished_at": "2026-12-01T10:00:00.000Z", "unpublished_by": "user:usr_…", "published_version": 4, "changed": true, "voided_schedule_id": null }
```

### `POST …/republish { dry_run? }` (owner)

Dry run preview: `{ published_state, published_version, can_republish, restores_version }`. Response `200`:

```json
{ "published_state": "live", "unpublished_at": null, "unpublished_by": null, "published_version": 4, "changed": true }
```

### Reads (additive fields)

- `GET …/website` (`website.website`), `website.get` and `website.status` add `published_state`, `unpublished_at`,
  `unpublished_by`.
  - `published_state`: `live`, `unpublished` (taken offline, version kept) or `never_published`. Use it for the
    switch and the banner.
  - `website.status.published` is `false` while offline; `published_version` stays.
- `GET /store/sedra/site` (storefront) while offline:
  `{ mode: "unpublished", published_state: "unpublished", config: null, unavailable: { since, branding { store_name, logo_url }, contact { phone, whatsapp, email, opening_hours } } }`.
  The field is absent in every other state. A preview link still shows the draft.

### MCP and Agent API

`website.unpublish { note? }` and `website.republish {}` (sensitive, `storefront:write`, manager): `dry_run` returns
the preview above; otherwise `pending_approval` with `approval_id`. MCP tool names: `website_unpublish`,
`website_republish`.

### Notification

Type `website_status`, target `{ kind: "website", id: <tenant id> }`, `data.event`: `unpublished` (severity
`warning`, `data.schedule_id` when a schedule was voided, `data.note`) or `republished` (info). Sent to owners and
managers.

## Errors

| HTTP | reason | English | Arabic |
| --- | --- | --- | --- |
| 409 | `never_published` | The website was never published; there is nothing to take offline. | لم يُنشر الموقع بعد، فلا يوجد ما يمكن إيقافه. |
| 409 | `never_published` (republish) | The website was never published; publish it instead. | لم يُنشر الموقع بعد، انشره بدلًا من ذلك. |
| 409 | `website_unpublished` (schedule) | The website is offline. Bring it back online or publish now instead of scheduling. | الموقع متوقف. أعِد تشغيله أو انشره الآن بدلًا من الجدولة. |
| 403 | `website_unpublished` (checkout, bookings; `code: store_unavailable`) | This store is temporarily closed and is not taking orders. | هذا المتجر مغلق مؤقتًا ولا يستقبل الطلبات. |
| 403 | `feature: website_publishing` (republish) | Website publishing is not included in this business's plan. | نشر الموقع غير مشمول في باقة هذا النشاط. |
| 403 | (role) | Only the owner can take the website offline in the app. | يمكن لمالك النشاط فقط إيقاف الموقع من التطبيق. |

Approval summary (`website_publish` kind): "Take the website offline (no online orders until it is back)" / "إيقاف
الموقع مؤقتًا (لا طلبات عبر الإنترنت حتى إعادته)"; "Bring the website back online" / "إعادة تشغيل الموقع".

## Customer page (storefront)

HTTP `503` with `Retry-After: 3600`, `Cache-Control: no-store`, `<meta name="robots" content="noindex">`. A `503` tells
search engines the closure is temporary, so the store keeps its search ranking for a short closure (a `200` closed
page, or `noindex` on a `200`, would replace or drop the indexed pages). For closures longer than a few weeks,
search engines may start dropping pages; that is the expected trade-off.
