BEGIN;

-- Reporting only. No existing tables, payments, opening balances or settlement
-- entries are modified. Use the same first-use condition as sales-service.js.
-- Keep the original view's column contract so migration 025 remains rerunnable.
CREATE OR REPLACE VIEW cashier_settlement_redeemed_sales AS
SELECT vs.organization_id, vs.cashier_user_id, vs.site_id, vs.id AS sale_id,
       vs.issued_at, vs.sale_price_tzs,
       round(vs.sale_price_tzs::numeric * a.commission_bps / 10000)::bigint AS commission_tzs,
       v.redeemed_at
FROM voucher_sales vs
JOIN cashier_settlement_accounts a USING (organization_id,cashier_user_id)
JOIN vouchers v ON v.id=vs.voucher_id AND v.organization_id=vs.organization_id
  AND v.site_id=vs.site_id
WHERE vs.sale_status='issued' AND v.status='redeemed'
  AND v.redeemed_at IS NOT NULL AND v.redeemed_at >= a.started_at;

CREATE OR REPLACE VIEW cashier_settlement_sales AS
SELECT organization_id,cashier_user_id,site_id,sale_id,issued_at,sale_price_tzs,commission_tzs
FROM cashier_settlement_redeemed_sales;

CREATE OR REPLACE VIEW cashier_settlement_report_expenses AS
SELECT organization_id,site_id,category,amount_tzs,expense_date,status FROM accounting_expenses
UNION ALL
SELECT organization_id,site_id,'voucher_commission',commission_tzs,
       (redeemed_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date,'active'
FROM cashier_settlement_redeemed_sales WHERE commission_tzs>0;

COMMIT;
