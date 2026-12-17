const pool = require('../config/database');
const {calculateSettlement}=require('./cashier-settlement-allocation');

// Owner-side cash movements, not voucher revenue or a reconciled bank statement.
// Entries do not store a historical site allocation; this report is organization-wide.
const getCashFlowReport = async ({organizationId,startDate=null,endDate=null}) => {
  if (!Number.isSafeInteger(Number(organizationId)) || Number(organizationId)<1) throw new Error('Invalid organization.');
  const params=[organizationId,startDate,endDate];
  const installed=Boolean((await pool.query("SELECT to_regclass('public.cashier_settlement_accounts') IS NOT NULL AND to_regclass('public.cashier_settlement_entries') IS NOT NULL AND to_regclass('public.cashier_settlement_redeemed_sales') IS NOT NULL AS ready")).rows[0].ready);
  const indicators=(await pool.query(`
    SELECT
      (SELECT COALESCE(SUM(COALESCE(net_amount_tzs,amount_tzs-COALESCE(gateway_fee_tzs,0))),0)::bigint
       FROM payment_transactions WHERE organization_id=$1 AND status='paid'
       AND ($2::date IS NULL OR (paid_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date >= $2)
       AND ($3::date IS NULL OR (paid_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date <= $3)) AS gateway_net,
      (SELECT COALESCE(SUM(amount_tzs),0)::bigint FROM accounting_expenses
       WHERE organization_id=$1 AND status='active' AND category<>'voucher_commission'
       AND ($2::date IS NULL OR expense_date >= $2) AND ($3::date IS NULL OR expense_date <= $3)) AS recorded_operating,
      (SELECT COALESCE(SUM(amount_tzs),0)::bigint FROM accounting_expenses
       WHERE organization_id=$1 AND status='active' AND category='voucher_commission'
       AND ($2::date IS NULL OR expense_date >= $2) AND ($3::date IS NULL OR expense_date <= $3)) AS manual_commission,
      (SELECT COALESCE(SUM(purchase_price_tzs),0)::bigint FROM accounting_assets
       WHERE organization_id=$1 AND ($2::date IS NULL OR purchase_date >= $2) AND ($3::date IS NULL OR purchase_date <= $3)) AS asset_purchases
  `,params)).rows[0];
  if (!installed) return {installed:false,indicators};
  const result=await pool.query(`
    WITH accounts AS (
      SELECT a.*,u.full_name
      FROM cashier_settlement_accounts a
      JOIN platform_users u ON u.id=a.cashier_user_id AND u.organization_id=a.organization_id
      WHERE a.organization_id=$1
        AND ($3::date IS NULL OR (a.started_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date <= $3)
    ), movements AS (
      SELECT e.cashier_user_id,
        COALESCE(sum(e.amount_tzs) FILTER (WHERE e.kind='handover' AND ($2::date IS NULL OR e.occurred_on >= $2)),0)::bigint AS handover_period,
        COALESCE(sum(e.amount_tzs) FILTER (WHERE e.kind='commission_payment' AND ($2::date IS NULL OR e.occurred_on >= $2)),0)::bigint AS paid_period,
        COALESCE(sum(e.amount_tzs) FILTER (WHERE e.kind='offset' AND ($2::date IS NULL OR e.occurred_on >= $2)),0)::bigint AS retained_period,
        COALESCE(sum(e.amount_tzs) FILTER (WHERE e.kind='handover'),0)::bigint AS handover_total,
        COALESCE(sum(e.amount_tzs) FILTER (WHERE e.kind='commission_payment'),0)::bigint AS paid_total,
        COALESCE(sum(e.amount_tzs) FILTER (WHERE e.kind='offset'),0)::bigint AS retained_total,
        jsonb_agg(jsonb_build_object('id',e.id::text,'kind',e.kind,'amount_tzs',e.amount_tzs::text) ORDER BY e.occurred_on,e.id) AS allocation_entries
      FROM cashier_settlement_entries e
      WHERE e.organization_id=$1 AND ($3::date IS NULL OR e.occurred_on <= $3)
        AND e.reverses_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM cashier_settlement_entries r WHERE r.organization_id=e.organization_id AND r.cashier_user_id=e.cashier_user_id AND r.reverses_id=e.id)
      GROUP BY e.cashier_user_id
    ), sales AS (
      SELECT cashier_user_id,
        sum(sale_price_tzs)::bigint AS gross_total, sum(commission_tzs)::bigint AS earned_total,
        jsonb_agg(jsonb_build_object('sale_price_tzs',sale_price_tzs::text,'commission_tzs',commission_tzs::text) ORDER BY redeemed_at,sale_id) AS allocation_sales,
        COALESCE(sum(commission_tzs) FILTER (WHERE $2::date IS NULL OR (redeemed_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date >= $2),0)::bigint AS earned_period
      FROM cashier_settlement_redeemed_sales
      WHERE organization_id=$1 AND ($3::date IS NULL OR (redeemed_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date <= $3)
      GROUP BY cashier_user_id
    )
    SELECT a.cashier_user_id,a.full_name,
      COALESCE(m.handover_period,0) AS cash_received,
      COALESCE(m.paid_period,0) AS commission_paid,
      COALESCE(m.retained_period,0) AS commission_retained,
      COALESCE(s.earned_period,0) AS commission_earned,
      a.opening_cash_tzs,a.opening_commission_tzs,
      COALESCE(s.allocation_sales,'[]'::jsonb) AS allocation_sales,
      COALESCE(m.allocation_entries,'[]'::jsonb) AS allocation_entries
    FROM accounts a LEFT JOIN movements m USING(cashier_user_id) LEFT JOIN sales s USING(cashier_user_id)
    ORDER BY a.full_name,a.cashier_user_id
  `,params);
  const totals={cash_received:0n,commission_paid:0n,commission_retained:0n,commission_earned:0n,cash_receivable:0n,commission_payable:0n,cash_overpayment:0n,commission_overpayment:0n,commission_pending_collection:0n};
  const positive=v=>v>0n?v:0n;
  const cashiers=result.rows.map(raw=>{
    const {allocation_sales,allocation_entries,...base}=raw;
    const {allocations,...state}=calculateSettlement(base,allocation_sales,allocation_entries);
    const row={...base,cash_due:state.cash_due,commission_due:state.commission_due,pending_earned:state.pending_earned};
    totals.commission_pending_collection+=BigInt(state.pending_earned);
    for(const key of ['cash_received','commission_paid','commission_retained','commission_earned']) totals[key]+=BigInt(row[key]);
    const cash=BigInt(row.cash_due), commission=BigInt(row.commission_due);
    totals.cash_receivable+=positive(cash);
    totals.commission_payable+=positive(commission);
    totals.cash_overpayment+=positive(-cash);
    totals.commission_overpayment+=positive(-commission);
    return {...row,net_cash:(BigInt(row.cash_received)-BigInt(row.commission_paid)).toString()};
  });
  const net=totals.cash_received-totals.commission_paid;
  return {installed:true,indicators,cashiers,hasAccounts:cashiers.length>0,
    totals:{...Object.fromEntries(Object.entries(totals).map(([key,value])=>[key,value.toString()])),
      net_cash:net.toString(),net_negative:net<0n,net_positive:net>0n}};
};
module.exports={getCashFlowReport};
