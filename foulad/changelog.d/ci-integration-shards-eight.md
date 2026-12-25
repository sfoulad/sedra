ci: backend integration runs in 8 shards so a shard no longer exhausts the Node heap

- Core CI only. The backend-integration job ran 4 shards of about 30 spec files in one in-band Jest process each; the
  process aborted with "JavaScript heap out of memory" (exit 134) near 5.4 GB of the 6144 MB limit. With
  `--experimental-vm-modules` every spec file leaves its vm context reachable (about 180 MB per integration spec), so heap
  grows with the number of files in a shard, not with any one spec.
- The job now runs 8 shards of 15-16 files. `check-integration-shards.mjs` also fails when a shard has more than 20 spec
  files, so a growing suite is told to add shards before a job runs out of memory. No test, check or runner size changed;
  every spec still runs exactly once. No API or contract change.
