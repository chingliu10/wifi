const pool = require('../config/database');
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });
const id = v => { const n = Number(v); if (!Number.isSafeInteger(n) || n < 1) throw fail('Invalid ID.'); return n; };
const amount = (v, min = 0) => {
  if (!/^\d+$/.test(String(v ?? ''))) throw fail('Enter an explicit whole TZS amount.');
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > 1e12) throw fail('Invalid TZS amount.');
  return n;
};
const note = v => {
  const s = String(v || '').trim();
  if (!s || s.length > 500) throw fail('A note of 1–500 characters is required.');
  return s;
};
const date = v => {
  const s = String(v || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw fail('Enter a valid transaction date.');
  const d = new Date(s+'T00:00:00Z');
  if (!Number.isFinite(+d) || d.toISOString().slice(0,10)!==s) throw fail('Invalid date.');
  return s;
};
const scope = ({user,organizationId,cashierId}) => {
  if (!user || user.active === false || !['client_owner','super_admin'].includes(user.role)) throw fail('Owner access required.',403);
  const org = id(organizationId);
  if (user.role === 'client_owner' && id(user.organization_id)!==org) throw fail('Access denied.',403);
  return [org,id(cashierId),id(user.id)];
};
const installed = async () => Boolean((await pool.query("SELECT to_regclass('cashier_settlement_accounts') AS name")).rows[0].name);
const cashier = async (db,org,cid) => {
  const r=await db.query("SELECT id,full_name,active FROM platform_users WHERE organization_id=$1 AND id=$2 AND role='cashier'",[org,cid]);
  if (!r.rowCount) throw fail('Cashier not found.',404);
  return r.rows[0];
};
const balances = async (db,org,cid) => (await db.query(`
  SELECT a.*,
    trim_scale(a.commission_bps::numeric / 100)::text AS rate_percent,
    (NOW() AT TIME ZONE 'Africa/Dar_es_Salaam')::date::text AS today,
    (a.started_at AT TIME ZONE 'Africa/Dar_es_Salaam')::date::text AS start_day,
    sales.cash_sales, sales.earned,
    sales.cash_sales - sales.earned AS business_share,
    trim_scale((10000 - a.commission_bps)::numeric / 100)::text AS business_rate_percent,
    entries.handover, entries.paid, entries.offset_tzs,
    entries.last_handover, entries.last_payment, entries.last_offset,
    entries.last_recorded_at,
    recent.cash_sales AS recent_cash_sales, recent.earned AS recent_earned,
    recent.cash_sales - recent.earned AS recent_business_share,
    a.opening_cash_tzs + sales.cash_sales - entries.handover - entries.offset_tzs AS cash_due,
    a.opening_commission_tzs + sales.earned - entries.paid - entries.offset_tzs AS commission_due,
    a.opening_cash_tzs + sales.cash_sales - entries.handover -
      a.opening_commission_tzs - sales.earned + entries.paid AS net_due
  FROM cashier_settlement_accounts a
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(sale_price_tzs),0)::bigint AS cash_sales,
           COALESCE(sum(commission_tzs),0)::bigint AS earned
    FROM cashier_settlement_sales WHERE organization_id=a.organization_id AND cashier_user_id=a.cashier_user_id
  ) sales
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(amount_tzs) FILTER (WHERE kind='handover'),0)::bigint AS handover,
           COALESCE(sum(amount_tzs) FILTER (WHERE kind='commission_payment'),0)::bigint AS paid,
           COALESCE(sum(amount_tzs) FILTER (WHERE kind='offset'),0)::bigint AS offset_tzs,
           (max(occurred_on) FILTER (WHERE kind='handover'))::text AS last_handover,
           (max(occurred_on) FILTER (WHERE kind='commission_payment'))::text AS last_payment,
           (max(occurred_on) FILTER (WHERE kind='offset'))::text AS last_offset,
           max(created_at) AS last_recorded_at
    FROM cashier_settlement_entries e
    WHERE e.organization_id=a.organization_id AND e.cashier_user_id=a.cashier_user_id
      AND e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM cashier_settlement_entries r WHERE r.reverses_id=e.id)
  ) entries
  CROSS JOIN LATERAL (
    SELECT COALESCE(sum(sale_price_tzs),0)::bigint AS cash_sales,
           COALESCE(sum(commission_tzs),0)::bigint AS earned
    FROM cashier_settlement_redeemed_sales
    WHERE organization_id=a.organization_id AND cashier_user_id=a.cashier_user_id
      AND (entries.last_recorded_at IS NULL OR redeemed_at > entries.last_recorded_at)
  ) recent
  WHERE a.organization_id=$1 AND a.cashier_user_id=$2
`,[org,cid])).rows[0] || null;
const getLedger = async args => {
  const [org,cid]=scope(args);
  const person=await cashier(pool,org,cid);
  if (!await installed()) return {person,installed:false};
  const account=await balances(pool,org,cid);
  if (!account) return {person,installed:true,account:null};
  const net=BigInt(account.net_due);
  account.net_cashier_pays=(net>0n?net:0n).toString();
  account.net_business_pays=(net<0n?-net:0n).toString();
  // Current-period sales are activity, not proof of settlement. Keep all prior
  // obligations and payments in the carry-forward, including partial payments.
  const carry=net-BigInt(account.recent_business_share);
  account.carry_cashier_pays=(carry>0n?carry:0n).toString();
  account.carry_business_pays=(carry<0n?-carry:0n).toString();
  const page=Math.max(1,Math.min(100000,Math.floor(Number(args.page)||1)));
  const result=await pool.query(`
    SELECT e.*, e.occurred_on::text AS date_label, u.full_name AS actor,
      (e.reverses_id IS NULL AND NOT EXISTS (SELECT 1 FROM cashier_settlement_entries r WHERE r.reverses_id=e.id)) AS can_reverse,
      EXISTS (SELECT 1 FROM cashier_settlement_entries r WHERE r.reverses_id=e.id) AS reversed
    FROM cashier_settlement_entries e JOIN platform_users u ON u.id=e.created_by_user_id
    WHERE e.organization_id=$1 AND e.cashier_user_id=$2 ORDER BY e.id DESC LIMIT 51 OFFSET $3
  `,[org,cid,(page-1)*50]);
  return {person,installed:true,account,entries:result.rows.slice(0,50),previousPage:page>1?page-1:null,nextPage:result.rows.length>50?page+1:null};
};
const openAccount = async args => {
  const [org,cid,actor]=scope(args);
  if (!await installed()) throw fail('Settlement migration is required.',503);
  const rate=String(args.rate ?? '');
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(rate) || Number(rate)>100) throw fail('Invalid commission rate.');
  const bps=Math.round(Number(rate)*100);
  const cash=amount(args.openingCash), commission=amount(args.openingCommission), notes=note(args.notes);
  await cashier(pool,org,cid);
  const result=await pool.query(`INSERT INTO cashier_settlement_accounts
    (organization_id,cashier_user_id,commission_bps,opening_cash_tzs,opening_commission_tzs,notes,created_by_user_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING cashier_user_id`,
    [org,cid,bps,cash,commission,notes,actor]);
  if (!result.rowCount) throw fail('This cashier already has an opening balance.',409);
};
const recordEntry = async args => {
  const [org,cid,actor]=scope(args);
  if (!await installed()) throw fail('Settlement migration is required.',503);
  const key=String(args.requestKey || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) throw fail('Invalid request key.');
  const notes=note(args.notes);
  const db=await pool.connect();
  try {
    await db.query('BEGIN');
    await cashier(db,org,cid);
    const lock=await db.query('SELECT 1 FROM cashier_settlement_accounts WHERE organization_id=$1 AND cashier_user_id=$2 FOR UPDATE',[org,cid]);
    if (!lock.rowCount) throw fail('Reconcile opening balances first.');
    let kind=String(args.kind || ''), value, day, reverse=null;
    if (kind==='reverse') {
      reverse=id(args.reversesId);
      const r=await db.query('SELECT kind,amount_tzs,occurred_on::text AS day FROM cashier_settlement_entries WHERE organization_id=$1 AND cashier_user_id=$2 AND id=$3 AND reverses_id IS NULL',[org,cid,reverse]);
      if (!r.rowCount) throw fail('Original settlement not found.',404);
      ({kind,amount_tzs:value,day}=r.rows[0]);
    } else {
      if (!['handover','commission_payment','offset'].includes(kind)) throw fail('Invalid transaction type.');
      value=amount(args.amount,1); day=date(args.occurredOn);
    }
    const existing=(await db.query('SELECT kind,amount_tzs,occurred_on::text AS day,reverses_id,notes FROM cashier_settlement_entries WHERE organization_id=$1 AND cashier_user_id=$2 AND request_key=$3',[org,cid,key])).rows[0];
    if (existing) {
      if (existing.kind!==kind || String(existing.amount_tzs)!==String(value) || existing.day!==day ||
        String(existing.reverses_id)!==String(reverse) || existing.notes!==notes) throw fail('Request already used for another transaction.',409);
    } else {
      if (kind==='offset' && reverse===null) {
        const a=await balances(db,org,cid);
        if (BigInt(value)>BigInt(a.cash_due) || BigInt(value)>BigInt(a.commission_due)) throw fail('Offset cannot exceed either outstanding balance.');
      }
      const result=await db.query(`INSERT INTO cashier_settlement_entries
        (organization_id,cashier_user_id,kind,amount_tzs,occurred_on,created_by_user_id,request_key,notes,reverses_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (reverses_id) DO NOTHING RETURNING id`,
        [org,cid,kind,value,day,actor,key,notes,reverse]);
      if (!result.rowCount) throw fail('This transaction has already been reversed.',409);
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally { db.release(); }
};
module.exports={getLedger,openAccount,recordEntry};
