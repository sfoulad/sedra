fix(store): the closed (taken-offline) store payload carries `site.business` like every other mode

- `GET /store/sedra/site` for a website taken offline (`mode: "unpublished"`, `published_state: "unpublished"`) now includes `business`, the public profile subset that docs/contracts/business-profile.md promises in every mode. Additive: no field is removed or changed; `unavailable` is unchanged. Regression test in integration-tests/http/website-unpublish.spec.ts.
