const pool = require('../../config/database');
const { checkPaymentStatus } = require('./payment-service');
const { activateSubscriptionForPayment } = require('../subscriptions/subscription-service');

const WINDOW_MS = 5 * 60 * 1000;
const INTERVAL_MS = 30 * 1000;
const MAX_PER_TICK = 10;
const MAX_STATUS_TIMEOUT_MS = 8000;
const LOCK = "wifi-payment-reconciliation-v1";

const mapStatus = value => {
  const status = String(value || '').trim().toLowerCase();
  if (['success', 'paid', 'completed'].includes(status)) return 'paid';
  if (['cancelled', 'canceled'].includes(status)) return 'cancelled';
  if (['failed', 'expired'].includes(status)) return status;
  return null;
};
const validateStatus = (payment, result) => {
  if (!result || result.reference !== payment.reference) throw new Error('reference_mismatch');
  if (result.currency && String(result.currency).toUpperCase() !== 'TZS') throw new Error('currency_mismatch');
  if (result.amountTzs !== null && result.amountTzs !== undefined &&
      Number(result.amountTzs) !== Number(payment.amount_tzs)) throw new Error('amount_mismatch');
  return mapStatus(result.status);
};

// Read only recent, initiated SplashPay transactions. No historic backfill, no
// DDL, no payment initiation, no fabricated expiry, no mutation of other providers.
const candidatesSql = `
  SELECT id, reference, provider_reference, amount_tzs, status, created_at
  FROM payment_transactions
  WHERE provider='splashpay' AND NULLIF(BTRIM(provider_reference),'') IS NOT NULL
    AND created_at > NOW() - INTERVAL '5 minutes' AND created_at <= NOW()
    AND (status='pending' OR (status='paid' AND
      (provisioning_status <> 'active' OR omada_portal_authorized_at IS NULL)))
  ORDER BY created_at, id LIMIT 200
`;
const updateSql = `
  UPDATE payment_transactions SET status=$4, updated_at=NOW(),
    paid_at=CASE WHEN $4='paid' THEN COALESCE(paid_at,NOW()) ELSE paid_at END
  WHERE id=$1 AND reference=$2 AND provider_reference=$3 AND provider='splashpay'
    AND status='pending' AND created_at > NOW() - INTERVAL '5 minutes'
  RETURNING reference
`;

const processPayment = async ({ db, payment, check = checkPaymentStatus,
  activate = activateSubscriptionForPayment, now = Date.now }) => {
  const remaining = new Date(payment.created_at).getTime() + WINDOW_MS - now();
  if (!Number.isFinite(remaining) || remaining <= 0 || remaining > WINDOW_MS ||
      payment.provider_reference == null) return 'outside_window';
  if (payment.status === 'paid') {
    // Already verified by another path; retry only incomplete provisioning.
    await activate({reference:payment.reference});
    return 'provisioned';
  }
  if (payment.status !== 'pending') return 'ignored';
  const signal = AbortSignal.timeout(Math.max(1, Math.min(MAX_STATUS_TIMEOUT_MS, remaining)));
  const result = await check({reference:payment.reference, signal});
  if (signal.aborted || now() >= new Date(payment.created_at).getTime()+WINDOW_MS) return 'outside_window';
  const status = validateStatus(payment,result);
  if (!status) return 'pending';
  const updated = await db.query(updateSql,[payment.id,payment.reference,payment.provider_reference,status]);
  if (!updated.rowCount) return 'already_handled';
  if (status === 'paid') await activate({reference:payment.reference});
  return status;
};

const createWorker = ({db=pool,check=checkPaymentStatus,activate=activateSubscriptionForPayment,now=Date.now,logger=console}={}) => {
  const attempts = new Map();
  let running=false;
  const tick = async () => {
    if (running) return {checked:0};
    running=true;
    let lock, acquired=false;
    try {
      lock=await db.connect();
      acquired=(await lock.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked',[LOCK])).rows[0].locked;
      if (!acquired) return {checked:0};
      const current=now();
      for (const [id,entry] of attempts) if (entry.expires<=current) attempts.delete(id);
      const rows=(await lock.query(candidatesSql)).rows;
      const selected=rows.filter(row=>!attempts.has(String(row.id)) ||
        current-attempts.get(String(row.id)).last>=INTERVAL_MS)
        .sort((a,b)=>(attempts.get(String(a.id))?.last??0)-(attempts.get(String(b.id))?.last??0))
        .slice(0,MAX_PER_TICK);
      // Two independent lanes; bounded requests and no overlapping sweeps.
      let cursor=0;
      const lane=async()=>{
        while(cursor<selected.length){
          const payment=selected[cursor++];
          const expires=new Date(payment.created_at).getTime()+WINDOW_MS;
          if (!Number.isFinite(expires) || expires<=now()) continue;
          attempts.set(String(payment.id),{last:now(),expires});
          try {
            const outcome=await processPayment({db, payment,check,activate,now});
            if (['paid','failed','cancelled','expired','provisioned'].includes(outcome))
              logger.log('PAYMENT RECONCILIATION:',{reference:payment.reference,outcome});
          } catch(error) {
            // Never log credentials, raw provider payloads, or customer details.
            logger.warn('PAYMENT RECONCILIATION RETRY:',{reference:payment.reference,
              reason:['reference_mismatch','amount_mismatch','currency_mismatch'].includes(error.message)?error.message:'verification_or_provisioning_error'});
          }
        }
      };
      await Promise.all([lane(),lane()]);
      return {checked:selected.length};
    } catch(error) {
      logger.error('PAYMENT RECONCILIATION WORKER UNAVAILABLE');
      return {checked:0};
    } finally {
      try {
        if(lock && acquired) await lock.query('SELECT pg_advisory_unlock(hashtext($1))',[LOCK]);
      } catch(error) {
        // Destroy the connection if unlock fails; never return a held lock to the pool.
        lock.release(true);
        lock=null;
      } finally {
        if(lock) lock.release();
        running=false;
      }
    }
  };
  return {tick};
};
let timer=null;
const startPaymentReconciliationWorker=()=>{
  if(timer || process.env.PAYMENT_RECONCILIATION_ENABLED==='false' ||
     String(process.env.PAYMENT_PROVIDER||'mock').toLowerCase()!=='splashpay') return;
  const worker=createWorker();
  timer=setInterval(()=>void worker.tick(),INTERVAL_MS);
  timer.unref();
  const initial=setTimeout(()=>void worker.tick(),5000);
  initial.unref();
  console.log('PAYMENT RECONCILIATION WORKER STARTED: 5-minute window, 30-second interval');
};
module.exports={createWorker,processPayment,startPaymentReconciliationWorker,validateStatus,candidatesSql,updateSql};
