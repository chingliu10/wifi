# Sales Analytics

Owners and platform administrators can open **Finance → Sales Analytics** or use the new link in **Reports**. The dashboard, its seven-day trend, cashier settlements, wallet, and payment processing are unchanged.

- The default period is the current month and the preceding eleven calendar months (the current month is partial). Select a calendar year, last 90 or 30 days, or a custom range of up to 366 days. Dates use East Africa Time. Chart points are daily, weekly (Monday start), or monthly depending on the period; first and last points may be partial.
- Compare individual cashiers, revenue channels (all cashiers together vs gateway and admin-issued vouchers), or total business sales. Check or uncheck sources to change the chart and selected sales total. Chart points show exact values for their actual date spans. The table always shows the whole selected period for all sources.
- Revenue is gross: paid gateway transactions at payment time and non-voided redeemed vouchers at first redemption using saved sale prices. Admin-created vouchers are a separate source. No issued-but-unused voucher, pending gateway payment, free access, handover, or commission payment is counted. Fees and commissions are not deducted.
- Tracked commission uses the existing migration 026 view when available; older sales without tracking remain unestimated. The coverage column shows how many redeemed vouchers have commission records. Inactive cashiers remain visible for history.
- All analytics queries are read-only and use the selected authenticated tenant. Cashiers cannot open the owner analytics page.

No new migration, dependency, or production data changes are required.

Tests: `node --test test/voucher-sales-analytics.test.js` (no database queries), and `npm run test:vouchers` against an isolated migrated test database via TEST_DATABASE_URL. The latter covers matching existing sales/dashboard totals, first redemption, tenant/role isolation and commission tracking.
