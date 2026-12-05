Availability corrections (owner directive 2026-12-05).

- Sign-in-first is the code default: `SEDRA_CUSTOMER_AUTH_V2` unset, empty or `1` is on, `qa` is test businesses only, anything else (for example `0`) is off and is meant for development and tests.
- Email codes, Google and Apple are production as soon as they are configured. `SEDRA_EMAIL_PRODUCTION`, `SEDRA_GOOGLE_PRODUCTION` and `SEDRA_APPLE_PRODUCTION` are ignored. Phone keeps `SEDRA_PHONE_PRODUCTION` and the SMS safeguards. A method that is not configured reports `not_configured` (email: `development_log_only`).
- Phone counts towards a sign-in requirement being met in every mode. The `PHONE_SIGN_IN_ON_WEB` constant is removed.
- Catalogue capabilities, `capability_definitions` and the business module list carry an additive `label`: `available`, `beta` or `coming`. `beta` is unchanged.
