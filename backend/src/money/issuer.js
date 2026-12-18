import { PTY, isSandbox } from './paymentology/config.js';
import { createLinkedCard } from './paymentology/client.js';
import { bad, HttpError } from '../validate.js';

export const simulator = () => process.env.NODE_ENV !== 'production' && isSandbox() && !PTY.localUrl;
export const products = () => simulator() ? ['Visa','Mastercard'].flatMap(network =>
  ['virtual','physical'].map(type => ({ code: network + '-' + type, network, type, funding: 'prepaid',
    terms: 'Sandbox only. No real funds, card delivery or purchases. No issuance or monthly fees.', version: 'sandbox-1' }))) : [];

// A processor credential is not a bank's approval. Replace the sandbox decision with the
// contracted issuer's signed KYC decision and approved product catalogue before going live.
export function application(body, verification) {
  const product = products().find(p => p.code === body?.product);
  if (!product) throw bad('This product is unavailable.');
  if (body.consent !== true || body.terms !== product.version) throw bad('Accept the current cardholder terms.');
  if (verification.status !== 'verified' || !verification.profile?.addressLine1) throw bad('Verify identity and address first.');
  return { product, consentAt: new Date().toISOString(), stages: ['Started','Verification pending','Identity verified','Issuer review'] };
}

export async function issue(request, reference) {
  if (!simulator()) throw new HttpError(403, 'Issuer approval integration required.');
  // No real identity attributes cross the simulation boundary.
  const r = await createLinkedCard({ reference, firstName: 'Sandbox', lastName: 'Driver' });
  const last = String(r.cardNumber || '').match(/(\d{4})$/)?.[1];
  if (r.resultCode !== 1 || !last || !/^SBX\d+$/.test(r.trackingNumber) || !/^\d{2}\/\d{2}$/.test(r.validDate))
    throw new HttpError(502, 'Invalid masked issuer response.');
  return { cardIdentifier: r.trackingNumber, maskedNumber: '**** **** **** ' + last, validDate: r.validDate,
    stages: [...request.stages,'Approved','Issued', ...(request.product.type === 'physical' ? ['Dispatched'] : [])] };
}
