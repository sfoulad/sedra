platform: optional encrypted copy of media files

- Off by default. When set up, a daily job copies the media bucket, encrypted by the backend, into the backup bucket through the backup ingest Worker; unchanged files are uploaded once per period.
- `foulad/tools/backup/restore-files.mjs` restores all files or one business. No app API change. Setup and restore: `foulad/docs/runbook.md`.
