import { db, now } from '../db.js';
import { encryptText, decryptText } from '../kyc.js';
import { bad } from '../validate.js';
import { initialize } from './paystack.js';

// Caller owns the pay:<id> lock and validates ownership and current lifecycle state.
export async function checkout(collection, owner, args, pending = {}) {
  const { reference, amountCents } = args;
  const prior = await db.byIdFresh('checkoutSessions',reference);
  if (prior) {
    if (prior.owner !== owner.id || prior.amountCents !== amountCents) throw bad('Payment session changed.');
    if (prior.url) return decryptText(prior.url);
  } else {
    const saved = await db.updateStrict(collection,owner.id,{pendingPaymentReference:reference,...pending},{
      when:{status:owner.status,pendingPaymentReference:owner.pendingPaymentReference ?? null},
      inserts:[{bucket:'checkoutSessions',doc:{id:reference,owner:owner.id,collection,amountCents,createdAt:now()}}],
    });
    if (!saved) throw bad('Refresh the payment details.');
  }
  const tx = await initialize(args);
  if (!tx.authorization_url?.startsWith('https://') || tx.reference !== reference) throw bad('Invalid checkout response.');
  await db.updateStrict('checkoutSessions',reference,{url:encryptText(tx.authorization_url)});
  return tx.authorization_url;
}
