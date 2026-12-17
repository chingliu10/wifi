const test=require('node:test');
const assert=require('node:assert/strict');
const {processPayment,createWorker,candidatesSql,updateSql}=require('../src/services/payments/payment-reconciliation-worker');

const now=()=>Date.parse('2026-12-09T09:00:00Z');
const payment=(extra={})=>({id:1,reference:'PAY-TEST',provider_reference:'PROVIDER-TEST',
  amount_tzs:500,status:'pending',created_at:new Date(now()-60000),...extra});
const success={reference:'PAY-TEST',status:'success',amountTzs:500,currency:'TZS'};
const setup=({result=success,rowCount=1}={})=>{
  const calls=[];
  return {calls,db:{query:async(sql,params)=>{calls.push(['update',sql,params]);return {rowCount};}},
    check:async({reference,signal})=>{calls.push(['check',reference]);assert.ok(signal instanceof AbortSignal);return result;},
    activate:async p=>calls.push(['activate',p.reference]),now};
};
test('recent payment is verified and provisioned once after guarded update',async()=>{
  const s=setup();
  assert.equal(await processPayment({...s,payment:payment()}),'paid');
  assert.deepEqual(s.calls.map(x=>x[0]),['check','update','activate']);
  assert.deepEqual(s.calls[1][2],[1,'PAY-TEST','PROVIDER-TEST','paid']);
  assert.match(updateSql,/status='pending'/);
  assert.match(updateSql,/provider='splashpay'/);
  assert.match(updateSql,/INTERVAL '5 minutes'/);
});
test('old, future, and uninitiated payments never call the provider or write',async()=>{
  const s=setup();
  for(const p of [payment({created_at:new Date(now()-300000)}),payment({created_at:new Date(now()-86400000)}),
    payment({created_at:new Date(now()+1000)}),payment({provider_reference:null})])
    assert.equal(await processPayment({...s,payment:p}),'outside_window');
  assert.deepEqual(s.calls,[]);
});
test('pending or processing status is not changed and never provisioned',async()=>{
  for(const status of ['pending','processing','unknown']){
    const s=setup({result:{...success,status}});
    assert.equal(await processPayment({...s,payment:payment()}),'pending');
    assert.deepEqual(s.calls.map(x=>x[0]),['check']);
  }
});
test('invalid identity, currency or amount cannot mark a payment paid',async()=>{
  for(const extra of [{reference:'other'},{amountTzs:1000},{currency:'USD'}]){
    const s=setup({result:{...success,...extra}});
    await assert.rejects(()=>processPayment({...s,payment:payment()}),/mismatch/);
    assert.deepEqual(s.calls.map(x=>x[0]),['check']);
  }
});
test('gateway final failure stops without activation; concurrent update does not duplicate activation',async()=>{
  const failed=setup({result:{...success,status:'failed'}});
  assert.equal(await processPayment({...failed,payment:payment()}),'failed');
  assert.deepEqual(failed.calls.map(x=>x[0]),['check','update']);
  const concurrent=setup({rowCount:0});
  assert.equal(await processPayment({...concurrent,payment:payment()}),'already_handled');
  assert.deepEqual(concurrent.calls.map(x=>x[0]),['check','update']);
});
test('checks finishing after deadline do not change payment; paid provisioning retry skips status API',async()=>{
  const s=setup();
  let clock=now();
  assert.equal(await processPayment({...s,payment:payment({created_at:new Date(now()-299000)}),
    now:()=>clock,check:async()=>{clock+=1500;return success;}}),'outside_window');
  assert.deepEqual(s.calls,[]);
  assert.equal(await processPayment({...s,payment:payment({status:'paid'})}),'provisioned');
  assert.deepEqual(s.calls,[['activate','PAY-TEST']]);
});
test('worker filters candidates in SQL, limits batch, and does not overlap or poll again immediately',async()=>{
  assert.match(candidatesSql,/provider='splashpay'/);
  assert.match(candidatesSql,/INTERVAL '5 minutes'/);
  assert.match(candidatesSql,/provider_reference/);
  const rows=Array.from({length:15},(_,i)=>payment({id:i+1,reference:'PAY-'+i}));
  const checked=[];
  const connection={query:async(sql)=>sql.includes('try_advisory')?{rows:[{locked:true}]}:
    sql.includes('advisory_unlock')?{rows:[{}]}:{rows},release:()=>{}};
  const worker=createWorker({db:{connect:async()=>connection},now,logger:{log(){},warn(){},error(){}},
    check:async({reference})=>{checked.push(reference);return {reference,status:'pending'};}});
  const result=await Promise.all([worker.tick(),worker.tick()]);
  assert.equal(result[0].checked,10);
  assert.equal(result[1].checked,0);
  await worker.tick();
  assert.equal(checked.length,15);
  assert.equal(new Set(checked).size,15);
});
