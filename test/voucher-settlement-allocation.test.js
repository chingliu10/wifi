const test=require('node:test');
const assert=require('node:assert/strict');
const {calculateSettlement}=require('../src/services/cashier-settlement-allocation');
const a={opening_cash_tzs:'2800',opening_commission_tzs:'2900'};
const sale=(g,c)=>({sale_price_tzs:String(g),commission_tzs:String(c)});
const e=(id,kind,amount)=>({id,kind,amount_tzs:String(amount)});
const sales=[sale(14500,2900),sale(2000,400)];
const handover=e(1,'handover',17300);
test('opening balances and collected commission are independent of current gross',()=>{
  const x=calculateSettlement(a,sales,[handover]);
  assert.equal(x.cashier_pays,'2000');assert.equal(x.business_pays,'5800');
  assert.equal(x.pending_business_share,'1600');assert.equal(x.pending_earned,'400');
  assert.equal(x.allocations['1'].opening,'2800');assert.equal(x.allocations['1'].voucher_cash,'14500');
  assert.equal(x.allocations['1'].commission,'2900');
});
test('payout affects only available payable; full payout does not settle gross',()=>{
  const partial=calculateSettlement(a,sales,[handover,e(2,'commission_payment',2000)]);
  assert.equal(partial.business_pays,'3800');assert.equal(partial.cashier_pays,'2000');
  assert.equal(partial.pending_cash_sales,'2000');
  const full=calculateSettlement(a,sales,[handover,e(2,'commission_payment',5800)]);
  assert.equal(full.business_pays,'0');assert.equal(full.cashier_pays,'2000');
});
test('partial collection releases proportional commission; reversal restores the allocation',()=>{
  const payout=e(2,'commission_payment',2000);
  const x=calculateSettlement(a,sales,[handover,payout,e(3,'handover',500)]);
  assert.equal(x.cashier_pays,'1500');assert.equal(x.business_pays,'3900');
  assert.equal(x.pending_earned,'300');assert.equal(x.pending_business_share,'1200');
  const reversed=calculateSettlement(a,sales,[handover,payout]);
  assert.equal(reversed.cashier_pays,'2000');assert.equal(reversed.business_pays,'3800');
});
test('opening-only collection does not earn commission; excess remains credit until new sales',()=>{
  const x=calculateSettlement(a,[],[e(1,'handover',3000)]);
  assert.equal(x.cash_credit,'200');assert.equal(x.commission_released,'0');assert.equal(x.business_pays,'2900');
  const y=calculateSettlement(a,[sale(1000,200)],[e(1,'handover',3000)]);
  assert.equal(y.cash_credit,'0');assert.equal(y.pending_cash_sales,'800');assert.equal(y.commission_released,'40');
});
test('explicit offset can settle the remainder and commission without automatic netting',()=>{
  const b={opening_cash_tzs:0,opening_commission_tzs:0};
  const x=calculateSettlement(b,[sale(1000,200)],[e(1,'handover',800),e(2,'offset',200)]);
  assert.equal(x.cashier_pays,'0');assert.equal(x.business_pays,'0');
});
test('partial rounding never creates extra commission',()=>{
  const b={opening_cash_tzs:0,opening_commission_tzs:0};
  const x=calculateSettlement(b,[sale(3,1)],[e(1,'handover',1),e(2,'handover',1),e(3,'handover',1)]);
  assert.equal(x.commission_released,'1');assert.equal(x.pending_earned,'0');
});
test('new sales accumulate and unpaid opening cash remains separate from split',()=>{
  const x=calculateSettlement(a,sales,[e(1,'handover',1000)]);
  assert.equal(x.cashier_pays,'18300');assert.equal(x.pending_cash_sales,'16500');
  assert.equal(x.opening_cash_remaining,'1800');assert.equal(x.business_pays,'2900');
});
