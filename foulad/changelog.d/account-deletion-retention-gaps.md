fix: account deletion retention gaps left after the safeguards (additive; no contract change)

- `eraseCustomer` is atomic for every caller: one conditional claim writes the pseudonym (`sedra_erase_claimed_at`), `sedra_erased_at` is written only when the personal fields are gone, and the erase audit row is written once. The inactivity closure finishes an erasure that was started and failed midway instead of exempting it.
- Linking a shopper account runs under the person's account lock, writes with an atomic merge and refuses a deleted account (`401 account_deleted`).
- Invitations and shop contacts are matched on the person's verified emails only; a seller shop contact phone is cleared on a shop the person was seated on when it equals a number they verified.
- File names typed on verification documents and helpdesk attachments are removed (the files stay). The owners of a business get one counts-only notice that integrations the person created stay active.
- Docs: `account-deletion.md`, `privacy-retention.md`, new `app-review-account-deletion.md`. The completion job stays OFF.
