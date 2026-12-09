### Helpdesk H1: businesses talk to Sedra support

- New: a business member with `support.view` / `support.reply` can open a conversation with Sedra support, reply, add
  internal notes and attach images or PDFs; managers (`support.manage`) change status, priority and category.
- New: Sedra administration has a queue at `/sedra/app/admin/helpdesk/conversations`, answers as "Sedra support", and can
  keep Sedra-only notes. Test businesses stay out of the queue for administrators who do not see test data.
- New permission keys `support.view`, `support.reply` (operator) and `support.manage` (manager); inbox notification types
  `conversation` (business, specialist `support`) and `helpdesk_admin` (Sedra administration).
- Contract: `docs/contracts/helpdesk.md` ("H1 as shipped"). Customer conversations, escalation and Maryam are H2.
