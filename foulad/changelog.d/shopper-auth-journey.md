storefront: mobile-number shoppers get an empty checkout email field

- Checkout: an account that signs in with a mobile number has no email address. The field (and the step summary) no longer shows Core's internal placeholder address; the shopper types their own. No contract change.
- Tests: the shopper journey (Google, Apple and mobile number: register, hand back to the store, check out signed in, sign out, sign in again) now runs through the real storefront Worker against real Core, with only the identity providers faked. The backend integration job installs the storefront's dependencies for it.
