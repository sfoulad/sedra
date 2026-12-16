promotions: validity dates, edit and delete

- Core: promotion codes can have a start and end (native Medusa campaign dates, enforced by Medusa at checkout). `promotions.create` takes optional `starts_at` and `ends_at`; `promotions.list` returns `starts_at`, `ends_at`, `schedule_state` and `used`; new `promotions.update` (value and dates) and `promotions.delete` (draft or inactive, unused only). AI assistants need an approval to make an active promotion larger or longer, and for every delete. Additive; no migration. See docs/contracts/promotion-validity.md.
