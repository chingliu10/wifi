const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const crypto=require('node:crypto');
const url=process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL=url;
process.env.PLATFORM_ENCRYPTION_KEY=process.env.PLATFORM_ENCRYPTION_KEY || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const pool=require('../src/config/database');
const ledger=require('../src/services/cashier-settlement-service');
const {createClientOwner,createCashier}=require('../src/services/auth-service');
const {createCashierVoucherSale,voidCashierVoucherSale,redeemVoucher}=require('../src/services/vouchers/voucher-service');
const {getAccountingReport}=require('../src/services/accounting-service');
const {getCashFlowReport}=require('../src/services/cash-flow-service');
test('settlement access rejects cashier and cross-tenant owner before database access',async()=>{
  await assert.rejects(()=>ledger.getLedger({user:{id:1,role:'cashier',organization_id:1},organizationId:1,cashierId:1}),/Owner access/);
  await assert.rejects(()=>ledger.getLedger({user:{id:1,role:'client_owner',organization_id:1},organizationId:2,cashierId:1}),/Access denied/);
});
test('settlement template compiles',()=>{
  require('handlebars').precompile(fs.readFileSync('views/admin/cashier-settlement.hbs','utf8'));
});
test('opening, handover, payout, offset, idempotency, reversal and tenant scope', {skip:!url},async()=>{
  const suffix=crypto.randomUUID();
  const org=(await pool.query("INSERT INTO organizations(name,slug,active,vouchers_enabled,voucher_portal_enabled) VALUES($1,$2,true,true,true) RETURNING id",['Settlement '+suffix,suffix])).rows[0];
  const site=(await pool.query("INSERT INTO sites(organization_id,name,slug,brand_name,active) VALUES($1,$2,$3,$4,true) RETURNING id",[org.id,'Site',suffix,'WiFi'])).rows[0];
  const user=await createClientOwner({organizationId:org.id,fullName:'Owner',username:'o-'+suffix,password:'Test123456!'});
  const c=await createCashier({organizationId:org.id,siteId:site.id,fullName:'Cashier',username:'c-'+suffix,password:'Test123456!'});
  const a={user,organizationId:org.id,cashierId:c.id};
  const pkg=(await pool.query("INSERT INTO packages(site_id,name,price_tzs,duration_seconds,active,sort_order) VALUES($1,'Hour',1000,3600,true,1) RETURNING id",[site.id])).rows[0];
  const saleArgs={organizationId:org.id,siteId:site.id,packageId:pkg.id,cashierUserId:c.id};
  const useVoucher=async issued=>{
    const mac='02:'+crypto.randomBytes(5).toString('hex').match(/../g).join(':');
    const device=(await pool.query('INSERT INTO devices (mac_address) VALUES ($1) RETURNING *',[mac])).rows[0];
    const args={organizationId:org.id,siteId:site.id,deviceId:device.id,clientMac:mac,code:issued.code};
    const redeemed=await redeemVoucher(args);
    assert.equal((await redeemVoucher(args)).reused,true);
    return redeemed;
  };
  const preUsed=await createCashierVoucherSale({...saleArgs,requestKey:crypto.randomUUID()});
  await useVoucher(preUsed); // redeemed before opening; not accrued again
  const preUnused=await createCashierVoucherSale({...saleArgs,requestKey:crypto.randomUUID()}); // counts only once used
  await assert.rejects(()=>ledger.openAccount({...a,rate:'20',openingCash:'',openingCommission:'2800',notes:'Agreed'}),/explicit/);
  await ledger.openAccount({...a,rate:'20',openingCash:'10000',openingCommission:'2800',notes:'Agreed'});
  let report=await ledger.getLedger(a);
  assert.equal(Number(report.account.net_due),7200);
  const occurredOn=report.account.today;
  const sale=await createCashierVoucherSale({...saleArgs,requestKey:crypto.randomUUID()});
  report=await ledger.getLedger(a);
  assert.equal(Number(report.account.cash_sales),0);
  assert.equal(Number(report.account.earned),0);
  assert.equal(Number(report.account.business_share),0);
  assert.equal(report.account.business_rate_percent,'80');
  assert.equal(report.account.rate_percent,'20');
  for (const [rate,share] of [['19.9','80.1'],['19.5','80.5'],['19.75','80.25']]) {
    const fractional=await createCashier({organizationId:org.id,siteId:site.id,fullName:'Fractional cashier',username:'f-'+crypto.randomUUID(),password:'Test123456!'});
    const fractionalArgs={...a,cashierId:fractional.id};
    await ledger.openAccount({...fractionalArgs,rate,openingCash:'0',openingCommission:'0',notes:'Test fractional rate'});
    const fractionalReport=await ledger.getLedger(fractionalArgs);
    assert.equal(fractionalReport.account.rate_percent,rate);
    assert.equal(fractionalReport.account.business_rate_percent,share);
  }
  assert.equal(Number(report.account.net_due),7200);
  assert.equal(Number(report.account.net_cashier_pays),7200);
  assert.equal(Number(report.account.net_business_pays),0);
  assert.equal(Number(report.account.commission_due),2800);
  const pnl=await getAccountingReport({organizationId:org.id,startDate:occurredOn,endDate:occurredOn});
  assert.equal(pnl.summary.voucher_commission,0);
  assert.equal(pnl.summary.voucher_gross,1000); // prior redemption still revenue
  const unusedFlow=await getCashFlowReport({organizationId:org.id,startDate:occurredOn,endDate:occurredOn});
  assert.equal(unusedFlow.totals.commission_earned,'0');
  await voidCashierVoucherSale({cashierUserId:c.id,saleId:sale.sale.id});
  report=await ledger.getLedger(a);
  assert.equal(Number(report.account.cash_sales),0);
  assert.equal(Number(report.account.earned),0);
  assert.equal(Number(report.account.business_share),0);
  assert.equal(Number(report.account.net_cashier_pays),7200);
  assert.equal((await getAccountingReport({organizationId:org.id,startDate:occurredOn,endDate:occurredOn})).summary.voucher_commission,0);
  const entry={...a,kind:'handover',amount:'4000',occurredOn,notes:'Cash received',requestKey:crypto.randomUUID()};
  await ledger.recordEntry(entry); await ledger.recordEntry(entry);
  await ledger.recordEntry({...a,kind:'commission_payment',amount:'800',occurredOn,notes:'Paid',requestKey:crypto.randomUUID()});
  await ledger.recordEntry({...a,kind:'offset',amount:'2000',occurredOn,notes:'Agreed retained',requestKey:crypto.randomUUID()});
  report=await ledger.getLedger(a);
  assert.equal(Number(report.account.cash_due),4000);
  assert.equal(Number(report.account.commission_due),0);
  assert.equal(Number(report.account.net_due),4000);
  const flowArgs={organizationId:org.id,startDate:occurredOn,endDate:occurredOn};
  let flow=await getCashFlowReport(flowArgs);
  assert.equal(flow.totals.cash_received,'4000');
  assert.equal(flow.totals.commission_paid,'800');
  assert.equal(flow.totals.commission_retained,'2000');
  assert.equal(flow.totals.net_cash,'3200');
  assert.equal(flow.totals.cash_receivable,'4000');
  assert.equal(flow.totals.commission_payable,'0');
  assert.equal(flow.indicators.manual_commission,'0');
  const prior=await getCashFlowReport({...flowArgs,startDate:'2000-01-01',endDate:'2000-01-01'});
  assert.equal(prior.hasAccounts,false);
  assert.equal(prior.totals.cash_received,'0');
  const other=await getCashFlowReport({...flowArgs,organizationId:0}).catch(e=>e);
  assert.match(other.message,/Invalid organization/);
  const isolatedOrg=(await pool.query("INSERT INTO organizations(name,slug,active) VALUES($1,$2,true) RETURNING id",['Other settlement',crypto.randomUUID()])).rows[0];
  const isolated=await getCashFlowReport({...flowArgs,organizationId:isolatedOrg.id});
  assert.equal(isolated.hasAccounts,false);
  assert.equal(isolated.totals.commission_paid,'0');
  const original=report.entries.find(e=>e.kind==='handover');
  await ledger.recordEntry({...a,kind:'reverse',reversesId:original.id,notes:'Correction',requestKey:crypto.randomUUID()});
  report=await ledger.getLedger(a);
  assert.equal(Number(report.account.cash_due),8000);
  assert.equal(report.account.last_handover,null);
  flow=await getCashFlowReport(flowArgs);
  assert.equal(flow.totals.cash_received,'0');
  assert.equal(flow.totals.net_cash,'-800');
  assert.equal(flow.totals.cash_receivable,'8000');
  await ledger.recordEntry({...a,kind:'handover',amount:'9000',occurredOn,notes:'Overpayment',requestKey:crypto.randomUUID()});
  report=await ledger.getLedger(a);
  assert.equal(Number(report.account.net_cashier_pays),0);
  assert.equal(Number(report.account.net_business_pays),1000);
  flow=await getCashFlowReport(flowArgs);
  assert.equal(flow.totals.cash_overpayment,'1000');
  assert.equal(flow.totals.cash_receivable,'0');
  assert.equal(flow.totals.net_cash,'8200');
  await assert.rejects(()=>pool.query('DELETE FROM cashier_settlement_entries WHERE id=$1',[original.id]),/append-only/);
  const post=await createCashierVoucherSale({...saleArgs,requestKey:crypto.randomUUID()});
  await useVoucher(post);
  await useVoucher(preUnused); // issued before opening, first redeemed after opening
  report=await ledger.getLedger(a);
  assert.equal(Number(report.account.cash_sales),2000);
  assert.equal(Number(report.account.earned),400);
  assert.equal(Number(report.account.business_share),1600);
  assert.equal(Number(report.account.cash_due),1000);
  assert.equal(Number(report.account.commission_due),400);
  assert.equal(Number(report.account.net_due),600);
  const redeemedPnl=await getAccountingReport(flowArgs);
  assert.equal(redeemedPnl.summary.voucher_gross,3000);
  assert.equal(redeemedPnl.summary.voucher_commission,400);
  flow=await getCashFlowReport(flowArgs);
  assert.equal(flow.totals.commission_earned,'400');
  assert.equal(flow.totals.cash_receivable,'1000');
  assert.equal(flow.totals.commission_payable,'400');
  assert.equal(flow.totals.cash_received,'9000');
  assert.equal(flow.totals.commission_paid,'800');
  // Date reporting must use redemption, not issuance, including across days.
  await pool.query("UPDATE voucher_sales SET issued_at=issued_at-INTERVAL '2 days' WHERE id=$1",[post.sale.id]);
  flow=await getCashFlowReport(flowArgs);
  assert.equal(flow.totals.commission_earned,'400');
  assert.equal((await getAccountingReport(flowArgs)).summary.voucher_commission,400);
  assert.equal((await pool.query('SELECT count(*)::int AS count FROM cashier_settlement_redeemed_sales WHERE organization_id=$1',[org.id])).rows[0].count,2);
});
test.after(async()=>{await pool.end();});

test('settlement UI renders real amounts, labelled mobile rows and intact submission fields',()=>{
  const h=require('handlebars').create();
  const render=h.compile(fs.readFileSync('views/admin/cashier-settlement.hbs','utf8'));
  h.registerHelper('formatTzs',v=>Number(v||0).toLocaleString('en-US'));
  h.registerHelper('formatDate',v=>String(v||''));
  const context={person:{id:4,full_name:'Adam <test>'},selectedOrg:{id:3},installed:true,requestKey:'form-key',
    account:{cash_sales:1000,earned:200,business_share:800,business_rate_percent:80,rate_percent:20,
      net_cashier_pays:800,net_business_pays:0,commission_due:200,cash_due:1000,notes:'<unsafe>',
      start_day:'2026-12-09',today:'2026-12-09'},
    entries:[{id:8,kind_label:'Cash received',can_reverse:true,requestKey:'reverse-key',amount_tzs:100,notes:'<unsafe>'}]};
  const page=render(context);
  assert.match(page,/Cashier pays business/);
  assert.match(page,/Total redeemed cashier voucher sales/);
  assert.match(page,/Only successfully redeemed/);
  assert.match(page,/Business share · 80%/);
  assert.match(page,/Cashier commission earned · 20%/);
  assert.match(page,/800 <small>TZS/);
  assert.match(page,/200 <small>TZS/);
  assert.match(page,/data-label="Transaction"/);
  assert.match(page,/name="kind" value="reverse"/);
  assert.match(page,/name="requestKey" value="reverse-key"/);
  assert.match(page,/action="\/admin\/cashiers\/4\/settlement"/);
  assert.match(page,/&lt;unsafe&gt;/);
  assert.doesNotMatch(page,/<unsafe>/);
  const opening=render({...context,account:null});
  for (const name of ['openingCash','openingCommission','rate','notes']) assert.ok(opening.includes('name="'+name+'"'));
  assert.match(opening,/name="kind" value="open"/);
  assert.doesNotMatch(opening,/name="kind" required/);
});

test('cash flow report template compiles',()=>{require('handlebars').precompile(fs.readFileSync('views/admin/reports.hbs','utf8'));});
