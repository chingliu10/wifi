const pool = require('../config/database');
const { REDEEMED_VOUCHER_SALES_SQL, hasSalesPermission, getSalesScope } = require('./sales-service');

const TIMEZONE = 'Africa/Dar_es_Salaam';
const DAY_MS = 86400000;
const iso = date => date.toISOString().slice(0, 10);
const dateOf = value => new Date(value + 'T00:00:00Z');
const shift = (value, days) => iso(new Date(dateOf(value).getTime() + days * DAY_MS));
const todayInTanzania = () => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit'
  }).formatToParts(new Date());
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return fields.year + '-' + fields.month + '-' + fields.day;
};
const validDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(dateOf(value).getTime()) && iso(dateOf(value)) === value;
const invalidRange = message => Object.assign(new Error(message), { statusCode: 400 });

const resolveAnalyticsRange = ({ period, year, from, to } = {}, today = todayInTanzania()) => {
  const currentYear = Number(today.slice(0, 4));
  const mode = ['last30', 'last90', 'last12', 'year', 'custom'].includes(period) ? period : 'last12';
  const chosenYear = year === undefined || year === '' ? currentYear : Number(year);
  const yearValid = Number.isInteger(chosenYear) && chosenYear >= 2000 && chosenYear <= currentYear;
  const safeYear = yearValid ? chosenYear : currentYear;
  let startDate;
  let endDate = today;
  if (mode === 'year') {
    if (!yearValid) throw invalidRange('Select a valid year.');
    startDate = safeYear + '-01-01';
    endDate = safeYear === currentYear ? today : safeYear + '-12-31';
  } else if (mode === 'last12') {
    const [y, m] = today.split('-').map(Number);
    startDate = iso(new Date(Date.UTC(y, m - 12, 1)));
  } else if (mode === 'custom') {
    if (!validDate(from) || !validDate(to) || from > to || to > today ||
        dateOf(to) - dateOf(from) > 365 * DAY_MS || from < '2000-01-01') {
      throw invalidRange('Choose valid dates through today, spanning at most 366 days.');
    }
    startDate = from;
    endDate = to;
  } else {
    startDate = shift(today, mode === 'last30' ? -29 : -89);
  }
  const days = (dateOf(endDate) - dateOf(startDate)) / DAY_MS + 1;
  const grain = mode === 'year' || mode === 'last12' || days > 120 ? 'month' : days > 31 ? 'week' : 'day';
  return { period: mode, year: safeYear, startDate, endDate, grain, today, currentYear };
};

const bucketStart = (value, grain) => {
  if (grain === 'month') return value.slice(0, 7) + '-01';
  if (grain === 'week') return shift(value, -((dateOf(value).getUTCDay() + 6) % 7));
  return value;
};
const nextBucket = (value, grain) => {
  if (grain !== 'month') return shift(value, grain === 'week' ? 7 : 1);
  const d = dateOf(value);
  d.setUTCMonth(d.getUTCMonth() + 1);
  return iso(d);
};
const buildBuckets = range => {
  const buckets = [];
  for (let key = bucketStart(range.startDate, range.grain); key <= range.endDate; key = nextBucket(key, range.grain)) {
    const end = shift(nextBucket(key, range.grain), -1);
    buckets.push({
      key, from: key < range.startDate ? range.startDate : key,
      to: end > range.endDate ? range.endDate : end
    });
  }
  return buckets;
};

const buildAnalytics = (range, rows, cashiers, commissionAvailable) => {
  const buckets = buildBuckets(range);
  const indexes = new Map(buckets.map((bucket, index) => [bucket.key, index]));
  const sources = new Map();
  const add = (id, kind, name = '') => {
    if (!sources.has(id)) sources.set(id, {
      id, kind, name, values: buckets.map(() => 0), amount: 0, count: 0, commission: 0, trackedCount: 0
    });
    return sources.get(id);
  };
  add('gateway', 'gateway');
  add('admin', 'admin');
  for (const cashier of cashiers) add('cashier:' + cashier.id, 'cashier', cashier.full_name);
  for (const row of rows) {
    const index = indexes.get(row.bucket);
    if (index === undefined) continue;
    const source = add(row.source, row.source === 'gateway' ? 'gateway' : row.source === 'admin' ? 'admin' : 'cashier');
    source.values[index] += Number(row.amount);
    source.amount += Number(row.amount);
    source.count += Number(row.sale_count);
    source.commission += Number(row.commission || 0);
    source.trackedCount += Number(row.tracked_count || 0);
  }
  const series = [...sources.values()];
  const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);
  const vouchers = series.filter(source => source.kind !== 'gateway');
  const total = sum(series, 'amount');
  return {
    buckets, sources: series.map(source => ({ ...source,
      share: total ? (100 * source.amount / total).toFixed(1) : '0.0'
    })),
    totals: { total, gateway: sources.get('gateway').amount,
      vouchers: sum(vouchers, 'amount'), count: sum(series, 'count') },
    commissionAvailable
  };
};

const getSalesAnalytics = async ({ user, organizationId, range }) => {
  if (!hasSalesPermission(user, 'sales.view_organization')) {
    throw Object.assign(new Error('Sales access is not permitted.'), { statusCode: 403 });
  }
  const scope = getSalesScope(user, organizationId);
  // Revalidate the bounded range even when called outside the admin route.
  if (!validDate(range?.startDate) || !validDate(range?.endDate) || range.startDate > range.endDate ||
      dateOf(range.endDate) - dateOf(range.startDate) > 365 * DAY_MS ||
      !['day', 'week', 'month'].includes(range.grain)) throw invalidRange('Invalid analytics range.');
  const [cashiers, schema] = await Promise.all([
    pool.query(`SELECT id, full_name FROM platform_users
      WHERE organization_id = $1 AND role = 'cashier' ORDER BY full_name, id`, [scope.organizationId]),
    pool.query("SELECT to_regclass('cashier_settlement_redeemed_sales') IS NOT NULL AS installed")
  ]);
  const commissionAvailable = schema.rows[0].installed;
  // The existing first-use view excludes unused/voided vouchers; commission
  // is optional and never deducted from gross revenue or inferred historically.
  const result = await pool.query(`
    WITH events AS (
      SELECT 'gateway'::text AS source, paid_at AS sold_at, amount_tzs::numeric AS amount,
        NULL::numeric AS commission
      FROM payment_transactions
      WHERE organization_id = $1 AND status = 'paid'
        AND paid_at >= ($2::date::timestamp AT TIME ZONE '${TIMEZONE}')
        AND paid_at < (($3::date + 1)::timestamp AT TIME ZONE '${TIMEZONE}')
      UNION ALL
      SELECT CASE WHEN vs.cashier_user_id IS NULL THEN 'admin'
        ELSE 'cashier:' || vs.cashier_user_id::text END,
        vs.sold_at, vs.sale_price_tzs::numeric,
        ${commissionAvailable ? 'cs.commission_tzs::numeric' : 'NULL::numeric'}
      FROM ${REDEEMED_VOUCHER_SALES_SQL} vs
      ${commissionAvailable ? `LEFT JOIN cashier_settlement_redeemed_sales cs
        ON cs.organization_id = vs.organization_id AND cs.sale_id = vs.id
        AND cs.cashier_user_id = vs.cashier_user_id` : ''}
      WHERE vs.organization_id = $1 AND vs.sale_status = 'issued'
        AND vs.sold_at >= ($2::date::timestamp AT TIME ZONE '${TIMEZONE}')
        AND vs.sold_at < (($3::date + 1)::timestamp AT TIME ZONE '${TIMEZONE}')
    )
    SELECT source, date_trunc($4::text, sold_at AT TIME ZONE '${TIMEZONE}')::date::text AS bucket,
      SUM(amount) AS amount, COUNT(*) AS sale_count, SUM(commission) AS commission,
      COUNT(commission) AS tracked_count
    FROM events GROUP BY 1, 2 ORDER BY 2, 1
  `, [scope.organizationId, range.startDate, range.endDate, range.grain]);
  return buildAnalytics(range, result.rows, cashiers.rows, commissionAvailable);
};

module.exports = { resolveAnalyticsRange, buildBuckets, buildAnalytics, getSalesAnalytics };
