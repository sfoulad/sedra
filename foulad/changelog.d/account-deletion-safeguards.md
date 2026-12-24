security: account deletion safeguards (additive)

- `GET /sedra/app/me/delete-request` previews the deletion (blockers, linked shopper account, what is erased and retained).
- `POST /sedra/app/me/delete-request` takes optional `delete_shopper_account` (default false; erasing needs `shopper_token`, a fresh strong sign-in of that shopper) and answers `shopper_account: none|retained|deleted`.
- `DELETE /admin/users/{id}` is refused (`409 holds_owner_seat`) while the person holds an owner seat; a soft-deleted user never counts as an owner.
- Deletion also anonymises the person's booking roster name and biography, the contact email and phone copied onto their seller shop, and registration invitations addressed to them.
- The `sole_owner` message no longer tells the owner to close the business (there is no such action). Financial and audit records are retained. The completion job stays off.
- Linking a shopping account refuses a signed-out customer token.
