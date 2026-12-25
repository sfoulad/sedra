- MCP/Core: every write capability now declares an `approvalPolicy` class (direct, approval, human_only, prohibited_ai) in
  one reviewed table (`approval-policy.ts`), resolved in one place in `pipeline.invoke`. Behaviour is unchanged except that
  `domains.add` is now refused to every machine credential (reason `human_only`) and the descriptor gains an additive
  `approval_class`. The four always-gated capabilities (campaigns.cancel/retry, quotations convert/send) are classified as
  approvals in the coverage documents (finding F11). Class confirm, thresholds and other open owner decisions are not
  implemented; rows waiting for them are listed in `approval-policy-pending.ts`.
