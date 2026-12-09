# Act as Business: no financial writes, full audit identity

- Administrators acting as a business can no longer record or confirm payments, issue or record refunds, create orders
  or change finance data. Refused with 403 `act_as_financial_write`; reads are unaffected. Owner decision 2026-12-08.
- Audit rows written by merchant routes outside the capability pipeline now carry the administrator and the grant id
  (channel `act_as`, `result_summary.act_as_grant`), like capability rows.
