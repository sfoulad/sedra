customers: correct the contact details of a business-held customer

- Core: new `customers.contact.update` (MCP `customers_contact_update`): a manager with `customers.manage` can correct the name, email and phone of a customer record the business created itself. A customer with their own Sedra account is refused (409 `customer_owns_identity`): their verified contact stays theirs. AI can only propose it. Audited by field name. Additive; no migration. See docs/contracts/customer-records.md.
