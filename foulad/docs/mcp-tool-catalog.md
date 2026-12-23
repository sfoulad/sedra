# MCP tool catalog

Generated from the live capability registry (`GET /sedra/agent/capabilities`). 46 capabilities + 2 gateway tools.
MCP tool name = capability name with dots replaced by underscores. `*` = required. Tenant-scoped tools also accept `tenant`; writes also take `idempotency_key`* and `dry_run`.

| MCP tool | Kind | Scope | Min role | Inputs | Description |
| --- | --- | --- | --- | --- | --- |
| `select_business` | session | – | – | `tenant`* | Sets the default business for the MCP session (validated against your memberships). |
| `current_business` | session | – | – | none | Shows the selected business. |
| `approvals_list` | read | `operations:read` | viewer | `status`, `outcome`, `id`, `limit`* | Lists sensitive operations awaiting or after human approval for a business. Agents cannot approve; a human must decide in Sedra Admin. Shows changes a person requested (`outcome: changes_requested`, `requested_changes`). |
| `approvals_revise` | write | `operations:read` | viewer | `approval_id`*, `input`*, `reason` | Answers a request for changes with the complete corrected input; proposed anew, a person approves it again. Only the proposing assistant, once per request. |
| `catalog_categories_create` | write | `catalog:write` | operator | `name`*, `name_ar`, `handle`, `parent_category_id` | Creates a product category in the selected business (optionally under a parent category of the same business). |
| `catalog_categories_list` | read | `catalog:read` | viewer | none | Lists the selected business's product categories. |
| `catalog_prices_bulk_update` | **sensitive (approval)** | `catalog:write` | manager | `changes`* | Changes prices of many variants in the business currency. Sensitive: returns a before/after preview and requires human approval before applying. |
| `catalog_products_create` | write | `catalog:write` | operator | `title`*, `title_ar`, `handle`, `description`, `description_ar`, `status`*, `thumbnail`, `category_ids`*, `variants`* | Creates a product in the selected business with one or more variants priced in the business currency, attaches it to the business's sales channel and seeds stock at the business's stock locations. Supports dry_run. Defaults to draft. |
| `catalog_products_delete` | **sensitive (approval)** | `catalog:write` | manager | `ids`* | Deletes products from the selected business. Sensitive: creates an approval request that a human manager must approve before anything is deleted. |
| `catalog_products_get` | read | `catalog:read` | viewer | `id`, `handle` | Returns one product of the selected business by id or handle. |
| `catalog_products_search` | read | `catalog:read` | viewer | `q`, `status`, `limit`*, `offset`* | Searches the selected business's products by text (title/handle/description) and status. Returns variants, SKUs and prices. Only this business's products are visible. |
| `catalog_products_update` | write | `catalog:write` | operator | `id`*, `title`, `title_ar`, `description`, `description_ar`, `status`, `thumbnail`, `category_ids` | Updates title, description, Arabic texts, status (draft/published), thumbnail or categories of a product in the selected business. Prices are changed with catalog.prices.bulk_update. |
| `customers_list` | read | `customers:read` | viewer | `q`, `limit`*, `offset`* | Lists customers of the selected business. Emails and phone numbers are masked; addresses and payment data are never returned. |
| `devices_config_update` | write | `inventory:write` | manager | `device_id`*, `display_message`, `maintenance_mode` | Updates non-safety business configuration of a device (display message, maintenance mode). Hardware control, dispensing and safety interlocks are NOT accessible. Supports dry_run. |
| `devices_list` | read | `operations:read` | viewer | none | Lists the selected business's vending machines / kiosks with status, last-seen time and latest telemetry. Agents can read device state but can never actuate hardware. |
| `devices_vends_list` | read | `orders:read` | viewer | `status`, `limit`* | Lists recent vending transactions (paid, dispensed, failed, refund requested) for the business's devices. |
| `inventory_levels_list` | read | `inventory:read` | viewer | `product_id`, `low_stock_threshold` | Lists stocked, reserved and available quantities per variant and stock location for the selected business. Optionally filter by product or a low-stock threshold. |
| `inventory_levels_set` | write | `inventory:write` | operator | `variant_id`*, `location_id`*, `stocked_quantity`, `adjust_by`, `note` | Sets the stocked quantity of a variant at one of the business's stock locations (absolute value, or a relative adjustment with `adjust_by`). Supports dry_run. |
| `inventory_levels_bulk_set` | write | `inventory:write` | operator | `rows`* (1-500: `variant_id` or `sku`, `stocked_quantity` or `adjust_by`, `location_id` or `location_code`), `default_location_id`, `note` | Sets stock for up to 500 variants in one batch, at the given or the business's default stock location. Never below zero or below reserved stock. All or nothing; dry_run returns a per-row preview (before, after, errors). |
| `inventory_levels_export` | read | `inventory:read` | viewer | `product_id`, `location_id` | Returns stock levels as CSV text (sku, variant_id, product, variant, location, location_name, quantity, reserved, available) for spreadsheet editing and re-import. |
| `inventory_stock_locations_list` | read | `inventory:read` | viewer | none | Lists the selected business's stock locations (warehouses, shops, vending machines). |
| `jobs_status` | read | `operations:read` | platform | none | Shows the heartbeat of Sedra background jobs (last run, status, run count). Platform-wide, read-only. |
| `marketplace_payouts_summary` | read | `reports:read` | viewer | `from`, `to` | Totals per vendor for a period: sales, marketplace commission and amount owed to the vendor (fulfilled orders only count as payable). Vendors see only their own line. |
| `marketplace_vendor_orders_list` | read | `orders:read` | viewer | `vendor_id`, `status`, `limit`* | Per-vendor shares of marketplace orders (items, subtotal, commission, payout, status). Vendors see only their own; operators can filter by vendor. |
| `marketplace_vendors_list` | read | `catalog:read` | manager | `status` | Lists the vendors selling in this marketplace with status, commission rate, product count and sales in the last 30 days. |
| `marketplace_vendors_set_commission` | **sensitive (approval)** | `payments:sensitive` | manager | `vendor_id`*, `commission_rate`* | Changes the commission percentage the marketplace keeps from a vendor's sales. Applies to new orders. Sensitive: requires human approval. |
| `marketplace_vendors_set_status` | write | `catalog:write` | manager | `vendor_id`*, `status`*, `reason` | Suspends a vendor (its products stay listed only if you also unpublish them) or reactivates it. Suspended vendors cannot make changes. |
| `operations_audit_log` | read | `operations:read` | manager | `limit`*, `actor_id` | Returns recent audited operations for a business, newest first. |
| `operations_failed` | read | `operations:read` | viewer | `limit`* | Returns recent failed or denied capability calls for a business (from the audit log) to help diagnose integration or permission problems. |
| `orders_fulfillment_create` | write | `orders:write` | operator | `order_id`*, `items`, `location_id` | Creates a fulfillment for all (or the listed) unfulfilled items of an order in the selected business, from one of its stock locations. Supports dry_run. |
| `orders_get` | read | `orders:read` | viewer | `id`* | Returns one order of the selected business including items, totals, payments and fulfillments. |
| `orders_list` | read | `orders:read` | viewer | `status`, `since`, `limit`*, `offset`* | Lists the selected business's orders, newest first, with payment and fulfillment status. Customer emails are masked. |
| `orders_refund` | **sensitive (approval)** | `payments:sensitive` | manager | `order_id`*, `amount`, `note` | Refunds all or part of an order's captured payment. Sensitive: creates an approval request; nothing is refunded until a human manager approves. |
| `platform_capabilities` | read | `platform:read` | platform | none | Lists every Sedra capability with its input schema, required scope and whether it needs approval. Only capabilities you hold the scope for are marked usable. |
| `platform_whoami` | read | `platform:read` | platform | none | Returns the authenticated identity, its granted scopes and the businesses it can access with which role. |
| `promotions_create` | write | `promotions:write` | manager | `code`*, `type`*, `value`*, `activate`* | Creates an order-level discount code for the selected business (percentage or fixed amount in the business currency). Created as draft unless activate=true. Supports dry_run. |
| `promotions_list` | read | `promotions:read` | viewer | none | Lists the selected business's promotions (codes, type, value, status). |
| `promotions_set_status` | write | `promotions:write` | manager | `id`*, `status`* | Changes a promotion's status (active / inactive / draft) in the selected business. |
| `reports_compare_businesses` | read | `reports:read` | platform | `from`, `to` | Compares sales across every business this identity can report on (it silently skips businesses it is not authorized for). Default period: last 30 days. |
| `reports_daily_briefing` | read | `reports:read` | viewer | `low_stock_threshold`* | One-call morning summary: today and yesterday vs the same days last week, orders waiting to be fulfilled, low-stock items and pending approvals. Times use Asia/Bahrain. |
| `reports_inventory` | read | `reports:read` | viewer | `low_stock_threshold`* | Stock totals for the selected business. out_of_stock and summary use the business overview's definition: per variant of a published product that tracks inventory, available quantity summed across the business's locations (out = 0, low = 1 to 5). low_stock_variants lists variants at or below the threshold (default 5) with their per-location rows; low_stock keeps the per-location rows at or below the threshold. |
| `reports_sales_summary` | read | `reports:read` | viewer | `from`, `to` | Revenue, order count, average order value, daily breakdown and top products for the selected business over a period (default last 30 days). Amounts are in the business currency (BHD has 3 decimals). |
| `storefront_content_get` | read | `storefront:read` | viewer | none | Returns the selected business's LIVE (published) storefront content (announcement bar, hero texts, SEO description) and theme tokens. The unpublished draft is website.get. |
| `storefront_content_update` | write | `storefront:write` | manager | `announcement`, `hero_title`, `hero_subtitle`, `seo_description`, `theme_tokens` | DEPRECATED: use website.update_draft. Kept for compatibility, with the same input and response plus draft fields. It no longer writes the live storefront: the announcement, hero title/subtitle, SEO description and theme colours (hex only) go into the website DRAFT through the same validation as website.update_draft (schema, content safety, colour contrast 4.5:1), and go live only when the draft is published (website.publish, a person approves). Supports dry_run. |
| `team_invitations_create` | write | `platform:read` | owner | `email`, `role`*, `vendor_id` | Creates a 7-day invitation. The person signs in to the Foulad app with Apple or Google and is admitted automatically if the email matches, or by entering the invite code. Vendor owners can only invite into their own vendor. |
| `team_invitations_list` | read | `platform:read` | owner | none | Pending and past invitations for this business (or your vendor). |
| `team_invitations_revoke` | write | `platform:read` | owner | `invitation_id`* | Cancels a pending invitation so its code no longer works. |
| `team_members_list` | read | `platform:read` | owner | none | People with access to this business (or to your vendor seat), with their roles. |
| `team_members_remove` | write | `platform:read` | owner | `member_id`* | Removes a person's access to this business (or to your vendor seat). You cannot remove yourself. |
| `tenant_config_get` | read | `platform:read` | viewer | none | Returns one business's configuration: currency, locales, timezone, domains, theme tokens, storefront content and the Medusa resources it owns (sales channels, stock locations). Contains no secrets. |
| `tenants_list` | read | `platform:read` | platform | none | Lists the businesses (tenants) this identity may operate, with currency, locales and its role. Use a business handle or id as the `tenant` argument of other tools. |

## Credential presets

- **read_only**: all `*:read` scopes.
- **operator**: all scopes except `payments:sensitive`.
- **custom**: any subset of scopes (Admin API).

Roles per business: `viewer < operator < manager < owner`. A call needs the scope **and** the role.
