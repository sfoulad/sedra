ops: job runs record memory readings

- Observation only, no behaviour change. Each scheduled job run and each phase of the database backup logs one `[sedra-mem]` line (rss, heap and external memory in MB), and a successful run stores `peak_rss_mb` (the highest reading seen at those points) as an additive key in the job heartbeat `details`. A SIGTERM adds one `[sedra-mem]` line with memory and uptime; Medusa's own shutdown handling is unchanged. Lines carry numbers only. No schema, migration, limit or configuration change; contracts unchanged.
