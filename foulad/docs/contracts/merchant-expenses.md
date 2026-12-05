# Merchant expenses: contract for Sedra Apple (Build 15)

Status: **Implemented on branch `feat/merchant-expenses`, not deployed.** Build against it once Core announces the
deployed commit. Additive only: no existing field, route or MCP tool changes.

A merchant records business expenses and sees them next to sales, to understand profit before tax. Merchant money,
never Sedra revenue. Not a tax figure.

## Rules

- **Currency:** always the business currency (`default_currency_code`), with its decimals (BHD, KWD, OMR: 3; others 2).
  Amounts are returned as **decimal strings** (`"12.345"`) and sums are exact. `amount` and `vat_amount` may be sent
  either as a JSON number (`12.345`) or, additively since 2026-12-05, as a **decimal string** (`"12.345"`); prefer
  strings, which cannot lose precision. See "Amounts as decimal strings" below.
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
- **Unchanged:** `expenses_total` and `net_before_tax` keep their meaning (gross `amount`); the expense summary does not
  split VAT. The history records changes to the new fields like any other.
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

## Profit before tax in the sales report (additive)

These calls gain new fields for managers and owners (not for marketplace vendor seats):

- `GET /reports/sales` and `finance.sales_report`;
- `reports.business_overview` (also `sales[]` and a top-level `expenses`).

Existing fields do not change, and viewers get the report exactly as before.

- `summary.by_currency[].expenses_total`: the period's expenses in that currency.
- `summary.by_currency[].net_before_tax`: `net_sales - expenses_total`, same currency only.
- `expenses`: `{ by_currency: [{ currency_code, count, expenses_total, net_sales, net_before_tax }], net_before_tax_available, note?, is_tax_figure: false }`.
  It also lists a currency that has expenses but no sales, so `net_before_tax` can be negative.
- `definitions.expenses_total` and `definitions.net_before_tax`.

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
| 400 | `invalid_input` / `invalid_vat_amount` | `vat_amount` is zero, negative or not less than `amount` | The VAT amount must be less than the expense amount (the amount includes VAT) | يجب أن تكون الضريبة أقل من مبلغ المصروف (المبلغ شامل الضريبة) |
| 400 | `invalid_input` / `invalid_vat_number` | `supplier_vat_number` is not 15 digits | Enter the 15-digit VAT account number from your NBR registration. | أدخل رقم حساب ضريبة القيمة المضافة المكوّن من 15 رقمًا من تسجيلك لدى الجهاز الوطني للإيرادات. |
| 409 | `conflict` / `managed_by_source` | update or delete of an expense whose `source` is not `manual` | This expense was created from another record (for example a supplier bill). Change it there | أُنشئ هذا المصروف من سجل آخر (مثل فاتورة مورد). عدّله من هناك |
| 409 | `idempotency_conflict` | key reused with a different body | This request was already used with different details | تم استخدام هذا الطلب سابقًا ببيانات مختلفة |
| 429 | `rate_limited` | too many requests | Too many requests. Try again shortly | طلبات كثيرة. حاول مرة أخرى بعد قليل |

Receipts: PNG, JPEG or PDF, at most 2 MB, checked by content. Otherwise `400 invalid_input`, with reason
`attachment_size` or `attachment_type`.
