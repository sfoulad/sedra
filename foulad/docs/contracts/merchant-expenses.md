# Merchant expenses: contract for Sedra Apple (Build 15)

Status: **Implemented on branch `feat/merchant-expenses`, not deployed.** Build against it once Core announces the
deployed commit. Additive only: no existing field, route or MCP tool changes.

A merchant records business expenses and sees them next to sales, to understand profit before tax. Merchant money,
never Sedra revenue. Not a tax figure.

## Rules

- **Currency:** always the business currency (`default_currency_code`), with its decimals (BHD, KWD, OMR and four more: 3; JPY and similar: 0; others 2; see "Exact decimal format").
  Amounts are returned as **decimal strings** (`"12.345"`) and sums are exact. `amount` and `vat_amount` may be sent
  either as a JSON number (`12.345`) or, additively since 2026-12-05, as a **decimal string** (`"12.345"`); prefer
  strings, which cannot lose precision. See "Exact decimal format" and "Amounts as decimal strings" below.
  Currencies are never added together.
- **Date:** `date` is a calendar date `YYYY-MM-DD` in the business timezone, not in the future. In a report period
  (`from` inclusive, `to` exclusive, instants), an expense counts when the start of its date falls in the period.
- **Categories (fixed):** `inventory_purchase`, `rent`, `salaries`, `utilities`, `marketing`, `delivery`, `fees`,
  `equipment`, `other`. Labels come back as `category_label {en, ar}`; render those, not the keys.
- **Payment methods (fixed):** `cash`, `bank_transfer`, `card`, `other` (`payment_method_label {en, ar}`).
- **Who:**
  - Record, correct or delete: business permission `expenses.record`. Defaults to managers and owners; owners grant
    or withdraw it per person with `team.permissions.set`.
  - Read (list, get, summary, receipt): managers and owners, because expenses include salaries.
  - A person who holds `expenses.record` but is below manager (for example an operator it was granted to) gets only
    `{ "expense": { "id", "revision" } }` and the flags (`replayed`, `unchanged`, `deleted`, `already_deleted`)
    back from create, update and delete.
  - The sales report shows the expense fields only to managers and owners, and never to marketplace vendor seats,
    whatever their role.
- **AI and integrations:** writes are proposals only (`202 pending_approval`, nothing recorded). A manager or owner
  approves in the app (`POST /sedra/app/approvals/{id}/decide`), and it is then recorded under the approver's
  name. The approval kind is `config_change`, the target is `{ type: "expense", id }` (create: `{ type: "business" }`),
  and the summary reads "Proposed expense…".
- **History:** every change is kept: `created`, `updated` (field `from`/`to`), `deleted`, with actor and channel.
  When an AI proposal was approved, the history also carries its `approval_id`. Deletion is soft: the expense leaves
  lists and reports, and `GET …/{id}` still returns it with `deleted`.
- **Marketplace vendor seats** see and record only their own expenses. Business reports use only the business's own
  expenses.
- **Idempotency:** send `Idempotency-Key: <uuid>` (or body `idempotency_key`) per user action and reuse it on retry.
  A retry returns the same expense. Reusing a key with a different body gives `409 idempotency_conflict`.

## Endpoints

Base: `https://api.sedra.one/sedra/app/businesses/{tenant}`. Session bearer token. `Cache-Control: no-store`.
The same operations are available as capabilities through `POST /sedra/app/invoke/{capability}`, the Agent API and
MCP (`finance_expenses_*`).

| Method and path | Capability | Body / query | Response |
| --- | --- | --- | --- |
| `POST /finance/expenses` | `finance.expenses.create` | `{ date, amount, category, payment_method, supplier?, description?, currency_code?, attachment?: { data_base64, filename? }, vat_amount?, supplier_vat_number?, document_number? }` | `{ expense }` (`replayed: true` on a retry) |
| `GET /finance/expenses` | `finance.expenses.list` | `?from_date&to_date` (inclusive, YYYY-MM-DD) `&category&payment_method&limit` (1-200, default 50) `&cursor` | `{ filters, count, next_cursor, totals: { by_currency: [{ currency_code, count, total }] }, expenses: [expense] }`, newest date first |
| `GET /finance/expenses/summary` | `finance.expenses.summary` | `?period` (today, this_week, this_month, last_7_days, last_30_days, last_month, this_year; default this_month) or `from&to` (ISO instants), `&interval` (day, week, month, quarter, year; default month) `&timezone&category` | see below |
| `GET /finance/expenses/{id}` | `finance.expenses.get` | | `{ expense, history: [{ id, kind, revision, actor, actor_name, channel, approval_id, changes, reason, at }] }` |
| `PATCH /finance/expenses/{id}` (POST accepted) | `finance.expenses.update` | `{ if_revision?, date?, amount?, category?, payment_method?, supplier?, description?, attachment?, vat_amount?, supplier_vat_number?, document_number?, reason? }`; `supplier`/`description`/`vat_amount`/`supplier_vat_number`/`document_number` may be `null` to clear | `{ expense }`; `{ expense, unchanged: true }` when nothing changed |
| `DELETE /finance/expenses/{id}` | `finance.expenses.delete` | `?reason=` or body `{ reason }` | `{ expense, deleted: true }` (`already_deleted: true` on repeat) |
| `GET /finance/expenses/{id}/attachment` | (people only) | | the receipt file (PNG, JPEG or PDF), `private, no-store` |

`expense`:

```json
{
  "id": "exp_01...", "date": "2026-11-30", "amount": "12.345", "currency_code": "bhd",
  "category": "rent", "category_label": { "en": "Rent", "ar": "الإيجار" },
  "description": "November rent", "supplier": "Landlord",
  "payment_method": "bank_transfer", "payment_method_label": { "en": "Bank transfer", "ar": "تحويل بنكي" },
  "vat_amount": null, "net_amount": "12.345", "supplier_vat_number": null, "document_number": null, "source": "manual",
  "has_attachment": false, "revision": 1, "vendor_id": null,
  "created_by": { "id": "user_...", "name": "Sara Ali" }, "created_at": "...", "updated_by": null, "updated_at": "...",
  "deleted": null, "is_sedra_revenue": false
}
```

`deleted`, when set: `{ at, by, reason }`.

Summary response:

```json
{
  "domain": "merchant_expenses", "is_sedra_revenue": false,
  "period": { "label": "this_month", "from": "...", "to": "...", "timezone": "Asia/Bahrain", "interval": "month", "first_date": "2026-11-01", "last_date": "2026-11-30", "boundaries": "..." },
  "filters": {},
  "summary": { "by_currency": [{ "currency_code": "bhd", "count": 3, "total": "12.695" }] },
  "by_category": [{ "category": "rent", "label": { "en": "Rent", "ar": "الإيجار" }, "by_currency": [{ "currency_code": "bhd", "count": 2, "total": "12.495" }] }],
  "by_payment_method": [{ "payment_method": "cash", "label": { "en": "Cash", "ar": "نقداً" }, "by_currency": [...] }],
  "series": [{ "bucket": "2026-11", "by_currency": [...] }],
  "definitions": { "expenses_total": "...", "net_before_tax": "...", "by_category": "..." }
}
```

## Input VAT on an expense (additive, 2026-12-05)

Finance foundation for VAT reports (design: `docs/design/finance-capabilities.md`). Nothing existing changes: older
clients that ignore the new fields keep working, and `amount` still means the gross amount paid.

- **Request fields (all optional):**
  - `vat_amount`: the part of `amount` that is VAT. A JSON number or a decimal string, like `amount`; more than 0, **less than `amount`**,
    at most the currency's decimals (BHD 3). Only for a business with a recorded VAT registration; otherwise
    `400 invalid_input / vat_not_registered`. `null` clears it on update.
  - `supplier_vat_number`: the supplier's 15-digit VAT number (spaces and hyphens are ignored; else
    `invalid_vat_number`).
  - `document_number`: the supplier's invoice or receipt number (text, at most 60 characters).
- **Response fields (always present on `expense`):** `vat_amount` (decimal string or `null`), `net_amount` (decimal string,
  `amount - vat_amount`, equal to `amount` when there is no VAT), `supplier_vat_number`, `document_number` (strings or
  `null`) and `source`.
- **`source`:** `manual` for every expense recorded by a person or an assistant. Other values (for example
  `supplier_bill`, from the purchasing feature) mark an expense owned by another record. Such an expense cannot be
  corrected or deleted here: `409 conflict / managed_by_source` (`details.source`, `details.source_id`). The app should
  hide edit and delete for `source != "manual"`.
- **Changed afterwards (2026-12-05, VAT by expense date):** VAT eligibility, the recoverable flag, the approval preview and
  the profit figures are defined in "VAT by expense date", "Recoverable and non-recoverable VAT" and "Profit before tax
  in the sales report" below. `amount` and `expenses_total` still mean the gross paid. The history records changes to the
  new fields like any other.
- **Capabilities:** the same fields on `finance.expenses.create` and `finance.expenses.update` (MCP `finance_expenses_*`).
  The approval kind and summary are unchanged.

## Amounts as decimal strings (additive, 2026-12-05)

`amount` and `vat_amount` on `POST /finance/expenses` and `PATCH|POST /finance/expenses/{id}` (and the capabilities
`finance.expenses.create` and `.update`) accept a decimal string as well as a JSON number. The number form behaves
exactly as before.

- A string is a plain decimal: digits with an optional `.` and fraction, optional surrounding spaces, for example
  `"12"`, `"12.5"`, `"12.345"`. No sign, thousands separator or exponent (`"1,5"`, `"1e3"`, `"-1"` are refused).
- It is parsed exactly and **never rounded**. More decimals than the currency allows (BHD 3, USD 2, JPY 0) is
  `400 invalid_input / too_many_decimals`, in the string and the number form alike. The response always returns
  decimal strings with the currency's decimals (`"5.500"`), whichever form was sent.
- Other refusals: `invalid_amount` (not a decimal, zero or negative) and `amount_too_large` (above 100,000,000), both
  `400 invalid_input`. For `vat_amount`, a value that is zero, negative or not below the amount keeps `invalid_vat_amount`
  when sent as a number; as a string, zero or negative is `invalid_amount` and not-below-the-amount is `invalid_vat_amount`.

## Exact decimal format (Apple: build against this text)

This is what the code does (`lib/foulad/finance/money.ts`, `lib/foulad/expenses.ts` `money()`), not an aspiration.

- **Type:** every money amount in a response is a JSON **string**, never a number: `"12.500"`. Never parse it as a float;
  use a decimal type (Swift `Decimal(string:)`).
- **Scale (decimals) is fixed per currency and always present, trailing zeros included.** BHD, KWD, OMR, JOD, TND, LYD and IQD: exactly **3**
  digits after the point (`"1.500"`, never `"1.5"`; zero is `"0.000"`; a negative is `"-12.695"`). USD, EUR and other
  2-decimal currencies: exactly 2 (`"1.50"`, `"0.00"`). JPY and the other 0-decimal currencies: no point (`"5"`); CLF and UYW: 4. The table is `CURRENCY_DECIMALS` in `money-precision.ts`. The scale comes from the
  expense's `currency_code`, which is the business currency; currencies are never added together.
- **Format:** optional leading `-`, digits, then `.` and the fixed number of digits. No thousands separator, no exponent, no
  `+`, no spaces, no locale. The point is always `.`.
- **Input:** `amount` and `vat_amount` accept a JSON number or a decimal string (`"12"`, `"12.5"`, `"12.500"` are all
  fine; `"1,5"`, `"1e3"`, `"-1"`, `"٣"` are refused `invalid_amount`). Input may carry fewer decimals than the scale; it
  is returned padded (`"12"` is stored and returned as `"12.000"`). **Input is never rounded:** more decimals than the
  scale is `400 invalid_input / too_many_decimals` (`details.decimals` = the scale), in the number and string form alike.
  Send strings: a JSON number such as `1.0005` is judged by its shortest decimal form, and one in exponent notation is
  refused.
- **Limits:** `amount` is more than 0 and at most `100000000`; `vat_amount` is more than 0 and less than `amount`.
- **VAT is recorded, not computed.** `vat_amount` is exactly what the supplier invoice shows; Core never derives it from a
  rate and never rounds it. `net_amount` = `amount - vat_amount` and `cost_amount` = `amount - recoverable VAT` are exact
  subtractions of two values that already have the scale, so they need no rounding.
- **Sums** (list `totals`, summary, sales report) add the stored values exactly (Postgres `numeric`, then decimal
  arithmetic) and print the result at the scale. They are never summed as floats and never across currencies.
- **Rounding rule** (only where a result could have more decimals than the scale, for example a percentage or a product
  in the shared finance code, and the display of a stored value that is over-precise): **half away from zero** to the
  currency's scale (`0.0005` becomes `0.001`, `-0.0005` becomes `-0.001`, `40.0025` becomes `40.003`). Where VAT is computed
  from a rate (checkout, invoices) it is rounded per line with this rule and the rounded lines are then summed; the sum
  of rounded lines, not the rounded sum, is the total. Merchant expenses never round: they refuse instead.

## VAT by expense date (additive, 2026-12-05)

Input VAT is judged by the business's VAT registration **on the expense date** (`date`), not by today's registration.

- **Registration dates:** `POST /businesses/{tenant}/vat` accepts, besides `registered` and `number`, optional
  `effective_from` and `effective_to` (`YYYY-MM-DD`, business calendar dates). `GET` returns them (`null` when unset).
  `effective_to` is allowed only with `registered: false` (the date a registration ended, inclusive) and must not be
  before `effective_from`; otherwise `400 invalid_input / invalid_effective_date` or `effective_to_requires_deregistration`.
- **Rule:** an expense may carry `vat_amount` only when the business was registered on its `date`: `effective_from <= date`
  and (no `effective_to` or `date <= effective_to`). Owner decision 2026-12-05: a registration without a recorded
  `effective_from` (including those recorded before the field existed) is not assumed for any date and no date is
  invented; VAT on an expense is refused with `vat_effective_from_required` until the owner records the real date
  (charging VAT at checkout is unaffected: it follows `registered`). A business that has never been registered has no
  registration on any date.
- **Reconciliation flags:** `GET` and `POST …/vat` also return `needs_effective_from` (a registration without its date)
  and `expenses_to_review` (expenses that carry VAT on a date the registration does not cover; all VAT expenses while the
  date is unknown). Existing expenses are never changed by a registration change: they are counted for the owner to
  review and correct (remove the VAT or fix the date).
- **Refusals** (`400 invalid_input`, on create, update and in the approval preview):
  - `vat_not_registered`: the business has no registration at all (unchanged).
  - `vat_effective_from_required`: it is registered but the date the registration took effect is not recorded.
    `details`: `expense_date`, `effective_from: null`, `effective_to`, `registration_state: "effective_from_unknown"`.
  - `vat_not_registered_on_date`: it has, but not on the expense date. `details`: `expense_date`, `effective_from`,
    `effective_to` (either may be `null`) and `registration_state` (`before_effective_from` or `after_effective_to`).
    The user message says to remove the VAT or correct the date.
- **Edits:** changing `date` of an expense that keeps VAT, or setting `vat_amount`, re-checks the rule on the new date.
  Changing only the amount, description and so on of an existing expense does not (a registration that changed later
  never blocks fixing an old expense).

## Recoverable and non-recoverable VAT (additive, 2026-12-05)

- **Request:** `vat_recoverable` (boolean, optional, default `true`) on create and update: whether the VAT is recoverable
  input VAT (reclaimed from the tax authority, so not a cost) or VAT the business cannot recover (part of the cost). It
  needs a `vat_amount` (on the expense or in the same request), else `400 invalid_input / vat_recoverable_without_vat`.
  Clearing the VAT resets it to `true`.
- **Response fields on `expense` (always present):** `vat_recoverable` (`true`, `false`, or `null` when there is no VAT),
  `vat_treatment` (`"none"`, `"recoverable_input_vat"` or `"non_recoverable_vat"`) and `cost_amount` (decimal string:
  `amount` minus recoverable VAT; equal to `amount` with no VAT or non-recoverable VAT). `net_amount` is unchanged
  (`amount - vat_amount`). Expenses recorded before this field read as `vat_recoverable: true` when they have VAT.
- **Totals:** list `totals.by_currency[]` and summary `summary.by_currency[]`, `by_category[].by_currency[]`,
  `by_payment_method[].by_currency[]` and `series[].by_currency[]` gain `recoverable_vat_total`,
  `non_recoverable_vat_total` and `cost_total` (decimal strings); `total` stays the gross.

## Approval preview (additive, 2026-12-05)

The preview of `finance.expenses.update` (dry run and the approval request an AI proposal becomes) is now:
`{ expense_id, before, after, changes, will_record }`.

- `before` and `after`: `{ date, amount, vat_amount, vat_recoverable, vat_treatment, net_amount, cost_amount }` (decimal
  strings; `vat_amount` and `vat_recoverable` are `null` without VAT). `after` is the expense as it will be once approved.
- `changes`: only the fields that change, each `{ from, to }` (same keys as the history: `date`, `amount`, `vat_amount`,
  `vat_recoverable`, `category`, ...). A change that touches only the VAT shows only the VAT fields; it is never reduced
  to the gross amount.
- `will_record`: the new values of the changed fields (kept from the earlier preview shape).
- The same validation as the real edit runs, so a refusal such as `vat_not_registered_on_date` appears in the preview.
- The preview of `finance.expenses.create` now also shows `vat_recoverable`, `vat_treatment`, `net_amount` and
  `cost_amount` inside `will_record` when it carries VAT.

## Profit before tax in the sales report (additive)

These calls gain new fields for managers and owners (not for marketplace vendor seats):

- `GET /reports/sales` and `finance.sales_report`;
- `reports.business_overview` (also `sales[]` and a top-level `expenses`).

Existing fields do not change, and viewers get the report exactly as before.

- `summary.by_currency[].expenses_total`: the period's expenses in that currency, gross (VAT included).
- `summary.by_currency[].recoverable_vat_total`, `.non_recoverable_vat_total` (additive, 2026-12-05): the VAT inside
  `expenses_total`, split by recoverability.
- `summary.by_currency[].expenses_cost_total` (additive, 2026-12-05): `expenses_total - recoverable_vat_total`, the
  expenses that count as a cost.
- `summary.by_currency[].net_before_tax`: `net_sales - expenses_cost_total`, same currency only. **Changed 2026-12-05:**
  it used to subtract the gross `expenses_total`. Recoverable input VAT is not an expense, so it no longer reduces profit;
  non-recoverable VAT is part of the cost and still does. The two figures are equal when no expense has recoverable VAT.
- `expenses`: `{ by_currency: [{ currency_code, count, expenses_total, recoverable_vat_total, non_recoverable_vat_total, expenses_cost_total, net_sales, net_before_tax }], net_before_tax_available, note?, is_tax_figure: false }`.
  It also lists a currency that has expenses but no sales, so `net_before_tax` can be negative.
- `definitions.expenses_total`, `.recoverable_vat_total`, `.non_recoverable_vat_total`, `.expenses_cost_total` and `.net_before_tax`.

When the sales report is filtered (`channel`, `payment_method`/`payment_provider`, `payment_status`, `category`),
`net_before_tax` is `null` and `net_before_tax_available` is `false`, because expenses cover the whole business.
Test businesses' expenses count only with `environment=sandbox`, like their sales.

## Errors

Envelope: `{ ok: false, status: "error", error: { code, message, details: { reason }, user_message: { en, ar } } }`.
Branch on `details.reason`.

| HTTP | code / reason | When | user_message (en) | user_message (ar) |
| --- | --- | --- | --- | --- |
| 400 | `invalid_input` / `too_many_decimals` | more decimals than the currency allows | Use at most 3 decimals for BHD | استخدم 3 منازل عشرية كحد أقصى لعملة BHD |
| 400 | `invalid_input` / `currency_mismatch` | `currency_code` is not the business currency | Expenses are recorded in the business currency (BHD) | تُسجَّل المصروفات بعملة النشاط (BHD) |
| 400 | `invalid_input` / `expense_date_in_future` | date after today (business timezone) | An expense cannot be dated in the future | لا يمكن تسجيل مصروف بتاريخ مستقبلي |
| 400 | `invalid_input` / `invalid_date`, `invalid_period`, `invalid_cursor`, `invalid_timezone`, `invalid_amount`, `amount_too_large` | malformed input | Some details are missing or invalid | بعض البيانات ناقصة أو غير صحيحة |
| 400 | `invalid_input` (schema) | unknown field, unknown category or method | Some details are missing or invalid | بعض البيانات ناقصة أو غير صحيحة |
| 403 | `forbidden` / `missing_permission` (`permission: "expenses.record"`) | the person lacks the permission | You do not have permission to do this | ليست لديك صلاحية للقيام بذلك |
| 403 | `tenant_forbidden` | not a member, or below manager for reads | You do not have access to this business | ليست لديك صلاحية الوصول إلى هذا النشاط التجاري |
| 403 | `forbidden` / `business_suspended` | writes on a suspended business | This business is suspended… | هذا النشاط التجاري موقوف… |
| 404 | `not_found` | unknown id, another business's id, deleted (for update), no receipt | Not found | غير موجود |
| 409 | `conflict` / `revision_conflict` (`current_revision`) | `if_revision` is stale | This expense was changed by someone else. Reload it and try again | عدّل شخص آخر هذا المصروف. أعد تحميله وحاول مرة أخرى |
| 400 | `invalid_input` / `vat_not_registered` | `vat_amount` sent for a business without a VAT registration | VAT can be recorded only after the business records its VAT registration | لا يمكن تسجيل ضريبة القيمة المضافة إلا بعد تسجيل النشاط في الضريبة |
| 400 | `invalid_input` / `vat_not_registered_on_date` | `vat_amount` on an expense dated before the VAT registration took effect (or after it ended); `details.expense_date`, `effective_from`, `effective_to`, `registration_state` | VAT cannot be recorded on an expense dated 2026-09-15: the business was not VAT registered on that date. Remove the VAT or correct the date. | لا يمكن تسجيل الضريبة على مصروف بتاريخ 2026-09-15: لم يكن النشاط مسجلاً في ضريبة القيمة المضافة في ذلك التاريخ. احذف الضريبة أو صحّح التاريخ. |
| 400 | `invalid_input` / `vat_recoverable_without_vat` | `vat_recoverable` sent for an expense without `vat_amount` | Say whether VAT is recoverable only when the expense has a VAT amount | حدّد قابلية استرداد الضريبة فقط عند وجود مبلغ ضريبة |
| 400 | `invalid_input` / `invalid_vat_amount` | `vat_amount` is zero, negative or not less than `amount` | The VAT amount must be less than the expense amount (the amount includes VAT) | يجب أن تكون الضريبة أقل من مبلغ المصروف (المبلغ شامل الضريبة) |
| 400 | `invalid_input` / `invalid_vat_number` | `supplier_vat_number` is not 15 digits | Enter the 15-digit VAT account number from your NBR registration. | أدخل رقم حساب ضريبة القيمة المضافة المكوّن من 15 رقمًا من تسجيلك لدى الجهاز الوطني للإيرادات. |
| 409 | `conflict` / `managed_by_source` | update or delete of an expense whose `source` is not `manual` | This expense was created from another record (for example a supplier bill). Change it there | أُنشئ هذا المصروف من سجل آخر (مثل فاتورة مورد). عدّله من هناك |
| 409 | `idempotency_conflict` | key reused with a different body | This request was already used with different details | تم استخدام هذا الطلب سابقًا ببيانات مختلفة |
| 429 | `rate_limited` | too many requests | Too many requests. Try again shortly | طلبات كثيرة. حاول مرة أخرى بعد قليل |

Receipts: PNG, JPEG or PDF, at most 2 MB, checked by content. Otherwise `400 invalid_input`, with reason
`attachment_size` or `attachment_type`.

## ERP expense emitter (off by default)

Core can send a merchant expense to the ERP ledger: `expense.recorded` on create, and on edit or delete `expense.reversed`
(then, for an edit, a new `expense.recorded`). It is controlled by `SEDRA_ERP_EXPENSE_EMITTER` (default off) and also needs the
existing ERP gates (erp_sync on, and the real-merchant ledger gates unchanged). With the flag off nothing changes: no ERP call,
no extra query, same responses. The flag is not a commercial gate and does not touch the real-merchant activation switch.

**Do not enable it** until Guardian has posted deployed evidence for ERP's `expense_integrity` migration, its unique indexes,
the backfill and a concurrency run (issue 39).

- Event ids: `exp_<expenseId>:recorded`; edit to revision n: `exp_<expenseId>:rev<n>` then `exp_<expenseId>:rec<n>` (waits for the reversal); delete: `exp_<expenseId>:deleted`.
- Payload: legacy fields only (date, category, description, amount, vat_amount, paid_from). No tax rate, tax object, supplier id, reference or attachment is sent; ERP derives tax. A non-recoverable VAT is not sent as `vat_amount` (the gross is the cost).
- Categories: rent, utilities, salaries, marketing, other map as is; delivery and fees map to `other`; equipment and inventory_purchase have no ERP category and stay a dead letter (`unmapped_category`) because they belong to fixed assets and supplier bills.
- Edit or delete of an already-synced expense never changes ERP in place. If a date involved (the original, or the new one) is inside a filed VAT period the request is refused with 409 `details.reason: period_closed` and nothing is changed. ERP refusals `period_closed`, `duplicate_reference` and `already_reversed` dead-letter the row with that code in its reason and are never retried.
- Visible gaps: with the emitter on and a ledger present, expense GET and list carry an additive `erp_sync: { status, reason, correction? }`. `status`: `synced`, `pending`, `held`, `not_synced`. `reason` is null or one word of a closed vocabulary (raw outbox text, HTTP statuses and exception names are never shown): `period_closed`, `duplicate_reference`, `already_reversed`, `not_an_expense`, `supplier_missing`, `supplier_duplicate`, `invalid_expense_account`, `invalid_funding_account`, `tax_not_configured`, `tax_registration_unknown` (ERP's confirmed code: the business's tax registration status needs confirming; Apple renders its own wording, Core ships no display text), `unmapped_category`, `pre_ledger`, `never_sent`, `out_of_date`, `not_in_ledger`, `erp_unavailable` (ERP down or retries exhausted), `erp_not_ready` (ERP migration still running; expense events only, retried with backoff for at most 7 days, then held and read as `erp_unavailable`), `rejected_other` (a 4xx refusal with an unknown or no code), `held` (anything else). A pending expense that is being retried reads `erp_unavailable` or `erp_not_ready`. Any ERP 422 `rejected` code is kept verbatim in the dead-letter reason of an expense event and never retried; more codes can be named for the vocabulary with `SEDRA_ERP_EXPENSE_HOLD_CODES` (comma separated). The field is absent with the flag off, without a ledger, and on vendor or sourced expenses.
- Corrections never read as finished early: `erp_sync` may carry an additive `correction`: `reversal_pending` (a delete or edit reversal is not yet accepted, or not yet enqueued), `reversal_held` (ERP refused it or it is dead-lettered), `replacement_pending` (reversal accepted, replacement in flight), `replacement_held` (reversal accepted, replacement refused: the expense reads `held` with ERP's reason). It is absent once ERP accepted everything (`synced`). A deleted expense whose reversal is not accepted stays discoverable: the expense list carries an additive `erp_corrections` array (same expense fields plus `erp_sync`; only while the emitter is on and the business has a ledger), up to 200 per page, with `erp_corrections_next_cursor` (pass it as `erp_corrections_cursor` for the next page). If the lookup itself fails the list omits `erp_corrections` and returns `erp_corrections_error: "erp_corrections_unavailable"` instead: an `erp_corrections` array, even an empty one, means the lookup succeeded and nothing else diverges, and reconcile counts it (`held` for a refused reversal, `gaps` for a reversal never enqueued, `corrections` per marker). Only an accepted reversal reads `synced`.
- Known limit (accepted): delete is a soft delete with no restore endpoint. While ERP has not accepted the reversal Core and the ledger diverge (gone in Core, still posted in ERP); this is the state the `reversal_*` corrections, `erp_corrections` and the reconcile counts make visible.
- Reconcile reports for alerting: a run walks every expense page by page (keyset on created_at, id; page size up to 2000, optional `maxPages` with a resumable `next_cursor`) and returns `gaps` (expenses whose ledger state differs from Core's), `held` (records ERP holds for a person), `scanned` and `counts` per action; the script also prints `erp_expense_gap_count=` and `erp_expense_held_count=`.
- An edit that would leave the ledger without the expense (new category unmapped, other currency, VAT not below the amount, date before the books) is refused with 409 `expense_not_postable` (`details.cause` names why) before anything is reversed.
- Gaps (expenses made while the emitter was off and dated on or after the books start, an enqueue that failed after the commit, an unsent edit or delete) are closed only by the explicit `reconcileExpenses` (dry run by default; `src/scripts/reconcile-erp-expenses.ts`, never scheduled, never run by the emitter). Until then an edit or delete of an unsynced expense sends nothing and reads `not_synced`.
- Still open: no restore endpoint for a deleted expense held by ERP; expenses dated before the books start stay `pre_ledger`; Core has no supplier id, expense account or tax treatment to send; attachments are not sent.
- Accounting timezone: the business configuration timezone (tenant `timezone`), falling back to Asia/Bahrain when missing or invalid; it decides whether an expense date is before the books start.
- Conformance: `integration-tests/http/erp-expense-emitter.spec.ts` drives the real outbox against a fake ERP that answers with the reply and error shapes documented in sedra-erp `docs/core-contracts/erp-expenses.md`. That proves conformance with the documented contract, not with the deployed ERP.

### Enable runbook (the flag stays off until Guardian's evidence and the owner's go-ahead)

Nothing schedules reconcile and the emitter never runs it, so a gap is found only by someone running it. When the flag is enabled for a business:

1. Dry run first, per business: `SEDRA_ERP_EXPENSE_EMITTER=1 RECONCILE_TENANT_ID=<tenant> npx medusa exec ./src/scripts/reconcile-erp-expenses.ts` (it writes nothing without `RECONCILE_APPLY=1`). Read `gaps`, `held`, `counts` and `corrections` in the JSON line.
2. Alert on the greppable line `erp_expense_gap_count=<n> erp_expense_held_count=<n> scanned=<n> dry_run=<bool>`: any `erp_expense_gap_count` above 0 means the ledger differs from Core and needs a person; `erp_expense_held_count` above 0 means ERP refused a record and it waits for a decision (the `erp_sync.reason` says why). Run the dry run on a schedule the operations owner chooses after approving it (it is not scheduled by Core), at least daily during the first weeks.
3. Apply only after reading the dry run (`RECONCILE_APPLY=1`); a second run is a no-op (deterministic event ids).
4. A long run stops after `maxPages` and prints `next_cursor`; resume with `RECONCILE_CURSOR=<next_cursor>`. A cursor Core did not issue fails the run with `invalid_cursor` (it never restarts from the first page); start again without a cursor.
5. Check `erp_corrections` on the expense list for deleted expenses whose reversal is still pending or held; an `erp_corrections_error` means that check itself failed, so treat it as unknown, not as clean.
6. ERP replies "not ready" (`migration_not_ready`, HTTP 503) for every event type it gates, expense events included; Core retries all of them the same way (see erp-gateway.md); after 7 days of it a row is held (`erp_unavailable`) instead of retrying for ever. Retry it from the failed-operations surface once ERP is ready; a requeue restarts the 7-day clock, and so does any answer other than "not ready".

### ERP's 422 body (checked against sedra-erp)

Checked read-only against sedra-erp `origin/main` (`docs/core-contracts/erp-expenses.md`, `endpoint/sedra_erp/api.py`, `events.py`): a refusal is HTTP 422 with the flat body `{"ok": false, "error": "rejected", "detail": "<free text>", "event_id": "<id>", "code": "<machine code>"}`; `code` is present only when ERP names one, `detail` is free text that can name documents or customers and is never stored by Core, and a shape error is `{"error": "invalid"}` with no code. Core parses `error == "rejected"` and a `code` matching `^[a-z][a-z0-9_]{1,39}$` (a Frappe `message` wrapper is also accepted), and keeps nothing else. A test pins this documented body. Update 2026-12-16 (read against sedra-erp `main` 50af6ed9, repository evidence only, not a deployment record): ERP main now answers 503 `{"ok": false, "error": "migration_not_ready", "code": "migration_not_ready", "capability": ..., "missing": [...], "event_id": ...}` for every gated capability (`api.py`, `readiness.py`, PR #72) and 422 `tax_registration_unknown` and `tax_registration_required` (PR #71, `tax_registration.py`). Core's handling of the first is unit and integration tested against the documented body; neither code is proven against a deployed ERP, and the ERP production migration (`migrate-sites`, then one `verify-integrity` pass) is not evidenced. `tax_registration_required` is not in `EXPENSE_HOLD_CODES`: an expense held for it reads `rejected_other` until the name is added (additive vocabulary change, Apple to confirm it tolerates a new reason). `SEDRA_ERP_EXPENSE_HOLD_CODES` can add a code without a deploy.

