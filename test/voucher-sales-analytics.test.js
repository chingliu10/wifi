const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Handlebars = require('handlebars');
const { translate } = require('../src/i18n/admin');
const pool = require('../src/config/database');
const { resolveAnalyticsRange, buildBuckets, buildAnalytics, getSalesAnalytics } =
  require('../src/services/sales-analytics-service');

test('rolling twelve months, calendar year and partial periods have inclusive EAT dates', () => {
  const range = resolveAnalyticsRange({}, '2026-12-17');
  assert.equal(range.startDate, '2026-01-01');
  assert.equal(range.endDate, '2026-12-17');
  assert.equal(range.grain, 'month');
  const buckets = buildBuckets(range);
  assert.equal(buckets.length, 12);
  assert.deepEqual(buckets.at(-1), { key: '2026-12-01', from: '2026-12-01', to: '2026-12-17' });
  const old = resolveAnalyticsRange({ period: 'year', year: '2024' }, '2026-12-17');
  assert.equal(old.endDate, '2024-12-31');
  assert.equal(buildBuckets(old)[1].to, '2024-02-29');
  const crossed = resolveAnalyticsRange({}, '2026-02-10');
  assert.equal(crossed.startDate, '2025-03-01');
  assert.equal(buildBuckets(crossed).length, 12);
  const week = buildBuckets(resolveAnalyticsRange({period:'last90'}, '2026-12-17'));
  assert.equal(week[0].from, '2026-09-19');
  assert.equal(week.at(-1).to, '2026-12-17');
  assert.equal(buildBuckets(resolveAnalyticsRange({period:'last30'}, '2026-12-17')).length, 30);
});

test('reject invalid, reversed, future or excessively long date ranges', () => {
  for (const opts of [
    { period:'custom', from:'2026-02-30', to:'2026-03-02' },
    { period:'custom', from:'2026-03-02', to:'2026-03-01' },
    { period:'custom', from:'2026-01-01', to:'2026-12-18' },
    { period:'custom', from:'2025-01-01', to:'2026-12-17' },
    { period:'year', year:'2027' },
    { period:'year', year:'nope' }
  ]) assert.throws(() => resolveAnalyticsRange(opts, '2026-12-17'), e => e.statusCode === 400);
});

test('source totals, zero-filled buckets, counts and tracked commission are separate', () => {
  const range = resolveAnalyticsRange({ period:'last30' }, '2026-12-17');
  const data = buildAnalytics(range, [
    { source:'cashier:1', bucket:'2026-12-16', amount:'1000', sale_count:'2', commission:'200', tracked_count:'2' },
    { source:'cashier:2', bucket:'2026-12-17', amount:'500', sale_count:'1', commission:null, tracked_count:'0' },
    { source:'gateway', bucket:'2026-12-17', amount:'1500', sale_count:'2', commission:null, tracked_count:'0' },
    { source:'admin', bucket:'2026-12-17', amount:'500', sale_count:'1', commission:null, tracked_count:'0' }
  ], [{ id:1, full_name:'Adam' }, { id:2, full_name:'Other' }, { id:3, full_name:'Empty' }], true);
  assert.deepEqual(data.totals, { total:3500, gateway:1500, vouchers:2000, count:6 });
  const adam = data.sources.find(s => s.id === 'cashier:1');
  assert.equal(adam.name, 'Adam');
  assert.equal(adam.values.at(-2), 1000);
  assert.equal(adam.values.at(-1), 0);
  assert.equal(adam.commission, 200);
  assert.equal(adam.trackedCount, 2);
  assert.equal(data.sources.find(s => s.id === 'cashier:2').trackedCount, 0);
  assert.ok(data.sources.find(s => s.id === 'cashier:3').values.every(value => value === 0));
  assert.equal(data.sources.reduce((sum, source) => sum + source.amount, 0), data.totals.total);
});

test('authorization and read-only SQL use session tenant and optional commission view', async t => {
  const range = resolveAnalyticsRange({ period:'last30' }, '2026-12-17');
  const queries = [];
  let installed = false;
  t.mock.method(pool, 'query', async (sql, args) => {
    queries.push({ sql, args });
    if (sql.includes('to_regclass')) return { rows:[{ installed }] };
    return { rows:[] };
  });
  await assert.rejects(getSalesAnalytics({ user:{id:7,role:'cashier',organization_id:3}, organizationId:8, range }),
    error => error.statusCode === 403);
  assert.equal(queries.length, 0);
  await getSalesAnalytics({user:{role:'client_owner',organization_id:3},organizationId:8,range});
  const read = queries.at(-1);
  assert.deepEqual(read.args, [3, range.startDate, range.endDate, 'day']);
  assert.match(read.sql, /status = 'paid'/);
  assert.match(read.sql, /v.status = 'redeemed'/);
  assert.match(read.sql, /sale_status = 'issued'/);
  assert.doesNotMatch(read.sql, /JOIN cashier_settlement_redeemed_sales/);
  installed = true;
  await getSalesAnalytics({user:{role:'super_admin'},organizationId:8,range});
  assert.equal(queries.at(-1).args[0], 8);
  assert.match(queries.at(-1).sql, /LEFT JOIN cashier_settlement_redeemed_sales/);
  for (const query of queries) assert.doesNotMatch(query.sql, /\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\b/i);
});

test('analytics template compiles, localizes and safely embeds chart data', () => {
  const hbs = Handlebars.create();
  hbs.registerHelper('t', key => translate('en', key));
  hbs.registerHelper('formatTzs', value => String(value));
  const source = fs.readFileSync(path.join(__dirname, '../views/admin/sales-analytics.hbs'), 'utf8');
  for (const match of source.matchAll(/\{\{t '([^']+)'/g)) {
    for (const lang of ['en', 'sw']) assert.notEqual(translate(lang, match[1]), match[1]);
  }
  const hostile = '"><script>alert(1)</script>';
  const html = hbs.compile(source)({ selectedOrg:{id:3}, chartData:JSON.stringify({name:hostile}),
    analytics:{totals:{},sources:[{name:hostile}]}, range:{}, periodOptions:[] });
  assert.ok(html.includes('/js/sales-analytics.js'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(!html.includes(hostile));
  const reports = fs.readFileSync(path.join(__dirname, '../views/admin/reports.hbs'), 'utf8');
  const layout = fs.readFileSync(path.join(__dirname, '../views/layouts/admin.hbs'), 'utf8');
  assert.match(reports, /\/admin\/sales-analytics\?org=/);
  assert.match(layout, /data-nav-path="\/admin\/sales-analytics"/);
});

test.after(async () => { await pool.end(); });
