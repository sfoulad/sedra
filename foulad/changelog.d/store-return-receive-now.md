storefront: a return can no longer be marked as received from a public route

- `POST /store/returns` refuses `receive_now` (403, `details.reason: receive_not_allowed`) before any lookup or write. A plain return request is unchanged, and so is receipt through the admin return routes.
