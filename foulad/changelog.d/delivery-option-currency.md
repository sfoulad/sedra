fix(delivery): delivery option prices report their own currency

- Core, delivery options (`delivery.options.list` and the create/update results, `/store/sedra/delivery-options`). `currency_code` is now the currency of the returned `amount`: the business currency when the option has a price in it (unchanged), otherwise the currency of the price used. No field is added, renamed or removed; an option with no price still returns `amount: null`.
- Amounts in different currencies are never compared or combined: the check for hiding a paid option while a cheaper one stays, the website "delivery from" text and the product page shipping rate only consider options priced in the business currency.
- Contract note: additive and backward compatible; documented in `docs/app-api.md`.
