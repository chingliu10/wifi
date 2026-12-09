# Cashier settlement rollout

- Apply migration 025 before using the new page. Existing data and existing voucher/payment/authentication flows are unchanged.
- Owner or super admin: Cashiers → Settlement. Pause issuance for that cashier, reconcile prior physical payments with them, then confirm explicit opening amounts and rate. Enter zero only if agreed. Historical unrecorded handovers are not inferred. No default rate is applied across tenants.
- Cash and commission accrue from non-voided cashier-issued vouchers after the opening timestamp; commission rounded per sale to whole TZS. The fixed rate cannot be edited in this release. Voids remove sale and commission from balances, consistent with the existing current-status reporting convention. For refunds relating to pre-opening sales, reconcile separately before opening or document a manual correction; no automatic historical inference.
- Record physical handovers, commission payments, and agreed offsets separately. Offsets reduce both balances. Reversal is append-only and preserves the original record. Last transaction dates exclude reversed entries. Negative balances indicate excess payment.
- Existing P&L recognizes revenue at first voucher use; the new commission expense accrues at issuance (timing can differ). Existing manual expenses remain intact. Do not enter the same new cashier commission as a manual expense; review existing manual commission on the cutover day for overlap. Opening liabilities and settlements are not new expenses.
- Run npm run test:vouchers using an isolated TEST_DATABASE_URL after migration. Back up production first; apply only migration 025 using psql in a staging copy first, then deploy code. Do not roll back by deleting ledger data. If reverting the app, retain the tables.

## Sales split display

The settlement screen shows the automatic business share and cashier commission independently from gross cash custody and the net payment direction. A 1,000 TZS voucher at 20% adds 800 TZS business share and 200 TZS earned commission. The gateway is not a source of cashier commission. No new database migration is required for this display change. Existing accounts and settlement entries remain unchanged. Retention must still be explicitly recorded as an offset; netting is not proof of payment.

## Cash flow report

Reports → Cash flow shows organization-wide recorded handovers, separate commission payments, non-cash offsets, and net owner-side cashier cash movement for the selected EAT date range. Outstanding gross receivables/payables and overpayments include opening balances and all valid sales and settlements through the selected end date. Voids/reversals restate the original period. No site filter is offered because entries lack immutable site attribution. Gateway net payments, manual expenses (commission separate) and asset purchases are reference indicators only, not reconciled cash or bank movements. No full cash balance, statement of cash flows or balance sheet is inferred. No migration beyond 025 is needed; read-only report, no new financial records.
