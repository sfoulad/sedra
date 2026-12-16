### Helpdesk H2: customers talk to businesses, Maryam helps (Beta)

- New: customers write to a business about an order or the store from their Sedra account (`/sedra/customer/helpdesk/*`),
  see only public messages, and can ask Sedra support to join after 48 hours without a reply.
- New: businesses answer customer conversations, keep internal notes, escalate to Sedra support (managers), and tag.
  Sedra administration sees a customer conversation only while it is escalated.
- New: Maryam classifies, tags and prioritizes conversations and drafts replies with the business's AI credits. AI is off
  by default: the business owner opts in (draft, then optionally automatic answers). With AI off, rules still classify,
  with no credits spent. Owners can let her answer simple order, delivery, product and booking questions herself. Money, complaints and requests for a
  person always go to a person. Without credits she pauses.
- New: AI assistants (MCP) can read support conversations and write drafts that a person sends.
- Contract: `docs/contracts/helpdesk.md` ("H2 as shipped").
