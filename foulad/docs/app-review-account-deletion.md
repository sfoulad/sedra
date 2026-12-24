# App Review note: account deletion (Sedra merchant app)

Where: Profile, Delete account. The app calls `GET /sedra/app/me/delete-preview` first and shows its text, then `POST /sedra/app/me/delete-request { confirm: "DELETE", delete_shopper_account? }`. Deletion is initiated and completed in the app; no email or website step is needed.

For the reviewer:

- Erased immediately: profile (name, email, phone, photo, preferences), sign-in methods, every session and device, push tokens and notifications, username, team memberships and the AI assistant connections the person authorised.
- Retained, and why (`retained_records` in the preview, same text in English and Arabic): `orders_payments_refunds`, `invoices_vat_ledger`, `payment_recorder_name`, `audit_approvals`, `session_hashes`, `business_content_ids`, `business_text`, `verification_documents`, `business_integrations`. These are financial, tax and audit records a business must keep; they refer to the person by an opaque internal id (and the name on payments they recorded). Sedra does not claim that all personal data is removed.
- Shopper account: if the person also has a linked shopper (customer) account, the deletion screen asks. By default it is unlinked and kept; if the person chooses to delete it, it is erased in the same request (`shopper_account` in the response: `unlinked_kept`, `deleted` or `none`). The choice is offered only when the preview says `shopper_delete_available` (the shopper account was linked with a strong, recent shopper sign-in, the same proof the shopper's own deletion needs); otherwise the person deletes the shopper account from the shopper account itself (`409 shopper_account_step_up_required`, nothing changed). The completion job never deletes a shopper account.
- Also erased: the title and specialties of the person's own booking staff profile (the profile becomes unbookable and the business owners are told how many upcoming bookings and services to reassign), a seller shop's contact email or phone that is the person's own, and the file names of helpdesk attachments the person uploaded (the files stay with the conversation).
- Business integrations the business relies on (payment gateway, accounting link, business API keys) stay active; the business owners are notified with counts.
- Only the sole owner of a business or seller shop is blocked, with a message to add another owner or close or transfer it first (`409 sole_owner`, `details.kind`); platform administrators are removed by another administrator.
- Deletion is irreversible.
