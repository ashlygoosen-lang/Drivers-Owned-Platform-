/**
 * Trip money movements.
 *
 *   Card payment received (Paystack → pool):   pool  DR fare      escrow DR→CR fare
 *   Trip completed, card:                       escrow DR fare     wallet CR earnings, fees CR fee
 *   Trip completed, business account:          receivable DR fare wallet CR earnings, fees CR fee
 *   Trip completed, cash (driver holds cash):  wallet DR fee      fees CR fee
 *   Paid trip cancelled → refund:              escrow DR fare     pool CR fare
 */
import { db, now, id } from '../db.js';
import { post, journal, cents, walletAccount } from './ledger.js';

export function recordCardPayment(booking, { reference, amountCents, provider }, build = post) {
  return build({
    type: 'payment.received', key: `payment:${reference}`,
    memo: `${provider} payment for ${booking.ref}`,
    lines: [{ account: 'pool', dr: amountCents }, { account: 'escrow', cr: amountCents }],
    meta: { bookingId: booking.id, bookingRef: booking.ref, reference, provider },
  });
}

/** Called once when a trip is completed. Idempotent per booking. */
function tripEntry(booking, build) {
  if (!booking.driverId || !['Cash','Card','Business account'].includes(booking.payment) ||
      (booking.payment === 'Card' && booking.paymentStatus !== 'paid')) throw new Error('Ineligible trip settlement');
  const fare = cents(booking.fare);
  const fee = cents(booking.driverServiceFee);
  const earnings = fare - fee;
  if (!Number.isSafeInteger(earnings) || earnings <= 0 || fee < 0) throw new Error('Invalid trip amounts');
  const wallet = walletAccount(booking.driverId);
  const meta = { fare, fee, earnings, bookingId: booking.id, bookingRef: booking.ref, driverId: booking.driverId, payment: booking.payment };
  let entry;
  if (booking.payment === 'Card' && booking.paymentStatus === 'paid') {
    entry = build({ type: 'trip.settled', key: `settle:${booking.id}`, memo: `Trip ${booking.ref} completed · card`, meta,
      lines: [{ account: 'escrow', dr: fare }, { account: wallet, cr: earnings }, { account: 'fees', cr: fee }] });
  } else if (booking.payment === 'Business account') {
    entry = build({ type: 'trip.settled', key: `settle:${booking.id}`, memo: `Trip ${booking.ref} completed · business account`, meta,
      lines: [{ account: 'receivable:business', dr: fare }, { account: wallet, cr: earnings }, { account: 'fees', cr: fee }] });
  } else {
    // Cash: the driver already holds the full fare, so only the DROP service fee moves.
    entry = build({ type: 'trip.cash_fee', key: `settle:${booking.id}`, memo: `Trip ${booking.ref} completed · cash (service fee)`, meta,
      lines: [{ account: wallet, dr: fee }, { account: 'fees', cr: fee }] });
  }
  return entry;
}

export function settlement(booking) {
  const entry = tripEntry(booking, journal);
  const notice = { id: id(), createdAt: now(), userId: booking.driverId, link: 'wallet', read: false,
    title: 'Trip earnings • ' + booking.ref,
    body: 'R' + (entry.meta.earnings / 100).toFixed(2) + (booking.payment === 'Cash' ? ' net in cash. Service fee charged to wallet.' : ' credited to wallet.') };
  return { patch: { settledAt: entry.createdAt, settlementEntryId: entry.id },
    inserts: [{ bucket: 'ledger', doc: entry }, { bucket: 'notifications', doc: notice }] };
}

// Only the offline demo seeder uses synchronous posting.
export function settleTrip(booking) {
  const entry = tripEntry(booking, post);
  db.update('bookings', booking.id, { settledAt: now(), settlementEntryId: entry.id });
  return entry;
}

export function recordRefund(booking, { reference, amountCents }, build = post) {
  return build({
    type: 'payment.refunded', key: `refund:${reference}`,
    memo: `Refund for cancelled trip ${booking.ref}`,
    lines: [{ account: 'escrow', dr: amountCents }, { account: 'pool', cr: amountCents }],
    meta: { bookingId: booking.id, bookingRef: booking.ref, reference },
  });
}

/** Monthly plan paid up front: the whole period's fares are held in escrow until each trip is driven. */
export function recordPlanPayment(plan, { reference, amountCents }) {
  return post({
    type: 'plan.payment_received', key: `plan-payment:${reference}`, memo: `Paystack payment for monthly plan ${plan.ref}`,
    lines: [{ account: 'pool', dr: amountCents }, { account: 'escrow', cr: amountCents }],
    meta: { planId: plan.id, planRef: plan.ref, reference, provider: 'Paystack' },
  });
}

/** Unused part of a monthly plan returned to the card when the period closes. */
export function recordPlanRefund(plan, { reference, amountCents }) {
  return post({
    type: 'plan.refunded', key: `plan-refund:${plan.id}`, memo: `Refund of unused trips, monthly plan ${plan.ref}`,
    lines: [{ account: 'escrow', dr: amountCents }, { account: 'pool', cr: amountCents }],
    meta: { planId: plan.id, planRef: plan.ref, reference },
  });
}
