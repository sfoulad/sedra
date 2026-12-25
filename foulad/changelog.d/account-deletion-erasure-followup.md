account deletion: unfinished erasures, linking during erasure, proved addresses, support names

- A customer erasure that failed midway is finished by the daily customer lifecycle job, with or without a closure notice (customer authentication v2 on, no retention hold). The account deletion completion job stays off.
- Additive reason code: `409 account_deletion_in_progress` when adding a sign-in method or claiming an earlier account into an account whose erasure has started.
- Merchant account deletion matches invitations and contact data only on proved addresses.
- Erasing a shopper removes their name from support messages and conversation history. No migration.
