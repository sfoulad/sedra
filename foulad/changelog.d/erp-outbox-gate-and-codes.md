- Accounting: the ERP outbox now treats a 503 `migration_not_ready` as a retryable readiness gate for every event type (it was
  limited to expense events), keeps ERP's machine `code` on every permanent 422 rejection (for example the three `bank.cleared`
  refusals), and retries a 423 (business suspended) instead of dead-lettering it. Contract: `docs/contracts/erp-gateway.md`.
