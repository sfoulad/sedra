# Act as Business: no financial writes, full audit identity

- Administrators acting as a business can no longer record or confirm payments, issue or record refunds, create orders
  or change finance data. Refused with 403 `act_as_financial_write`; reads are unaffected. Owner decision 2026-12-08.
- Audit rows written by merchant routes outside the capability pipeline now carry the administrator and the grant id
  (channel `act_as`, `result_summary.act_as_grant`), like capability rows.
- Also refused while acting: in-person booking payments, vendor commission changes and customer request decisions. A
  registry test keeps new money capabilities from slipping through.
- Act as Business is now off by default: it needs `SEDRA_ACT_AS_ENABLED=1`. Unset or any other value (the kill switch) makes start, end and list answer 404 and the header is ignored.
