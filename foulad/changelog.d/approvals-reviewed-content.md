approvals: an approval applies only to what was reviewed

- An approval request records what the person reviews. If it changes before the decision, nothing is applied (`changed_since_request`).
- Release note: requests already pending at deploy time for these actions (website publish, schedule, republish and discard; quotation send; promotion activation and deletion; product publishing, product and variant deletion, product pictures; bulk price changes; delivery and service changes; plan and objective decisions; refunds; vendor commission; allocation reversal; package change and cancellation) are refused with `approval_needs_renewal`. Ask for them again.
- Assistants now need a person's approval to suspend or reactivate a vendor, discard unpublished website changes, and change the pictures of a published product.
