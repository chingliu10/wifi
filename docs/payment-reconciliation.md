# Five-minute payment reconciliation safety worker

- Automatically enabled only for PAYMENT_PROVIDER=splashpay; optional kill switch PAYMENT_RECONCILIATION_ENABLED=false.
- Scans at most 200 recent rows every 30 seconds and attempts at most 10 per sweep, two concurrently, with an eight-second or remaining-window status API timeout. Advisory lock prevents duplicate worker sweeps. Under load some payments may not be checked before the deadline.
- Only initiated payments created within the last five minutes qualify, including recent in-flight payments after a restart. Older transactions are ignored. No new database fields, migrations, deletions or historical backfill.
- Uses the existing authenticated status API, guarded pending-only updates scoped to the exact transaction and existing subscription provisioning service. Browser polling and signed webhooks remain independent and unchanged. Incomplete provisioning of recently paid transactions is retried within the same window without checking the gateway again.
- Only authoritative provider terminal states update payment status; pending/unknown/error responses leave records unchanged. Verify merchant reference and amount/currency where returned, consistent with the existing API contract. No new charges. No automatic expiry after five minutes.
- Five-minute cutoff applies to the worker, not existing browser polling or webhook delivery. A late payment may require manual verification. Provider calls already in progress are bounded by the remaining time; provisioning may finish later.
- Test on isolated database before deploying. Monitor PAYMENT RECONCILIATION WORKER STARTED and PAYMENT RECONCILIATION logs. Disable worker via environment flag and restart only the wifi process if necessary.
