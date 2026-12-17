'use strict';

// Rebuild current allocations from immutable active movements and redeemed sales.
// Opening cash first; then oldest redemption first. Prior excess cash is a credit
// automatically applied to future sales. Whole TZS cumulative lot rounding avoids
// extra or missing commission on split payments. This is an as-of reconstruction.
function calculateSettlement(account, sales, entries) {
  const n=v=>BigInt(v??0);
  const min=(a,b)=>a<b?a:b;
  const positive=v=>v>0n?v:0n;
  const opening=n(account.opening_cash_tzs), openingCommission=n(account.opening_commission_tzs);
  const lots=sales.map(s=>({gross:n(s.sale_price_tzs),commission:n(s.commission_tzs),allocated:0n}));
  const gross=lots.reduce((a,s)=>a+s.gross,0n);
  const earned=lots.reduce((a,s)=>a+s.commission,0n);
  let openingRemaining=opening, cursor=0, collected=0n, released=0n, handover=0n, paid=0n, offsets=0n, credit=0n;
  const allocations={};
  const commissionAt=(lot,amount)=>lot.gross===0n?0n:(lot.commission*amount*2n+lot.gross)/(2n*lot.gross);
  for(const e of entries){
    const value=n(e.amount_tzs);
    if(e.kind==='commission_payment'){
      paid+=value;
      allocations[String(e.id)]={payment:value.toString()};
      continue;
    }
    if(e.kind!=='handover'&&e.kind!=='offset')throw new Error('Unknown settlement entry type');
    if(e.kind==='handover')handover+=value;else offsets+=value;
    let remaining=value, allocated=0n, commission=0n;
    const historical=min(remaining,openingRemaining);
    openingRemaining-=historical; remaining-=historical;
    while(remaining>0n&&cursor<lots.length){
      const lot=lots[cursor];
      const take=min(remaining,lot.gross-lot.allocated);
      const before=commissionAt(lot,lot.allocated);
      lot.allocated+=take;
      const delta=commissionAt(lot,lot.allocated)-before;
      remaining-=take; allocated+=take; commission+=delta;
      if(lot.allocated===lot.gross)cursor++;
    }
    collected+=allocated; released+=commission; credit+=remaining;
    allocations[String(e.id)]={opening:historical.toString(),voucher_cash:allocated.toString(),business_share:(allocated-commission).toString(),commission:commission.toString(),credit:remaining.toString(),is_collection:true};
  }
  const pendingGross=gross-collected, pendingCommission=earned-released;
  const cashDue=openingRemaining+pendingGross-credit;
  const commissionDue=openingCommission+released-paid-offsets;
  const fields={cash_sales:gross,earned,business_share:gross-earned,handover,paid,offset_tzs:offsets,
    opening_cash_remaining:openingRemaining,opening_cash_settled:opening-openingRemaining,
    collected_voucher_cash:collected,collected_business_share:collected-released,commission_released:released,
    pending_cash_sales:pendingGross,pending_earned:pendingCommission,pending_business_share:pendingGross-pendingCommission,
    cash_due:cashDue,commission_due:commissionDue,
    cashier_pays:positive(cashDue),business_pays:positive(commissionDue),cash_credit:positive(-cashDue),commission_credit:positive(-commissionDue),
    accrued_commission_balance:commissionDue+pendingCommission};
  return {...Object.fromEntries(Object.entries(fields).map(([k,v])=>[k,v.toString()])),allocations};
}

module.exports={calculateSettlement};
