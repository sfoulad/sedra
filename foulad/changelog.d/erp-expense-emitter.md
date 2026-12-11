accounting: ERP expense emitter, off by default

- Core can send expense create, edit and delete to the ERP ledger (`expense.recorded`, `expense.reversed`; an edit is reverse-and-re-record) behind `SEDRA_ERP_EXPENSE_EMITTER`, default off and additionally behind the existing ERP gates. With the flag off behaviour is unchanged.
- Additive: a new 409 `period_closed` reason on expense update and delete, only while the emitter is on. The outbox event type check gains `expense.recorded` and `expense.reversed` (migration widens a constraint).
- Must not be enabled until ERP expense integrity evidence is posted. See `docs/contracts/merchant-expenses.md`.
