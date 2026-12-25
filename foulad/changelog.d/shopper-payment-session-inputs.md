payments: stricter shopper inputs on payment sessions

- Shopper payment session requests keep only `method`, `return_url`, `email`, `scenario` and `capture` in `data`.
- The manual system provider is not accepted on shopper routes.
- A booking deposit is confirmed only by a payment provider that takes money online.
- No migration and no flag change.
