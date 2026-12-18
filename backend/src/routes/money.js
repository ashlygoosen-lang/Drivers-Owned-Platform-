import { Router } from 'express';
import { requireStepUp } from './auth.js';
import express from 'express';
import { reviewRoutes, unmatched } from '../money/review.js';
import { db, settings, id, now, nextRef, nextNumber } from '../db.js';
import { requireAuth, requireRole, checkPassword } from '../auth.js';
import { isDemoUser } from '../demoPolicy.js';
import { withLock } from '../lock.js';

// SEC-006: changing the payout bank account needs the password, and withdrawals to a changed account
// wait BANK_CHANGE_HOLD_HOURS, so a stolen session can't redirect a driver's earnings straight away.
const BANK_HOLD_H = () => Number(process.env.BANK_CHANGE_HOLD_HOURS ?? 24);
import { COMPANY } from '../config.js';
import { encryptText, decryptText, getVerification, recompute, audit, notify } from '../kyc.js';
import { checkout } from '../money/checkout.js';
import { journal, post, cents, rands, balance, walletAccount, walletBalance, statement, trialBalance } from '../money/ledger.js';
import { recordCardPayment, recordRefund, recordPlanPayment } from '../money/settlement.js';
import { addHistory as planHistory, KINDS as PLAN_KINDS } from '../plans.js';
import * as paystack from '../money/paystack.js';
import { PTY, cardsEnabled, isSandbox, checksum, terminalId } from '../money/paymentology/config.js';
import * as pty from '../money/paymentology/client.js';
import { handleRemote, POLICY, declineText } from '../money/paymentology/remote.js';
import { buildCall, buildKlv, xmlDate } from '../money/paymentology/xmlrpc.js';
import { str, int, oneOf, wrap, bad, HttpError } from '../validate.js';

import * as issuer from '../money/issuer.js';
import { insights, localDate, midnight, statementMonth } from '../money/insights.js';
const router = Router();
function sensitive(req, res, next) {
  if (process.env.NODE_ENV === 'production' && !req.user.mfa?.enabledAt)
    return next(new HttpError(403, 'Enable two-step sign-in in your DROP web profile first.'));
  return requireStepUp(req, res, next);
}
router.use(['/wallet','/finance'], (req, res, next) => {
  res.set('Cache-Control','no-store');
  next();
});
const finance = requireRole('admin', 'finance');
const driverOnly = requireRole('driver');

reviewRoutes(router, driverOnly, finance, sensitive);

export const WITHDRAWAL = {
  min: cents(process.env.WITHDRAWAL_MIN || 50),
  fee: cents(process.env.WITHDRAWAL_FEE || 0),
  cashDebtLimit: cents(process.env.CASH_DEBT_LIMIT || 300),
};
const PUBLIC_URL = () => (process.env.PUBLIC_URL || '').replace(/\/$/, '');
export const BANKS = ['ABSA', 'Capitec', 'Discovery Bank', 'FNB', 'Investec', 'Nedbank', 'Standard Bank', 'TymeBank', 'African Bank', 'Bank Zero', 'Other'];

/* ---------------- Passenger payments (Paystack) ---------------- */
router.get('/payments/config', (_req, res) => res.json({ card: paystack.paystackEnabled(), mode: paystack.paystackMode() }));

/** Confirm a card payment exactly once, whether the webhook or the passenger's return arrives first (or both, on two servers). */
async function markPaid(bookingIn, tx) {
  return withLock(`pay:${bookingIn.id}`, async () => {
  const booking = await db.byIdFresh('bookings', bookingIn.id);
  if (!tx.reference || tx.reference !== booking.pendingPaymentReference) throw bad('Payment reference mismatch.');
  if (booking.paymentReference === tx.reference) return booking;
  if (booking.payment !== 'Card' || booking.paymentStatus !== 'pending') throw bad('Unexpected payment state.');
  const amount = Number(tx.amount);
  if (tx.status !== 'success') throw bad('This payment was not successful.');
  if (amount !== cents(booking.fare) || String(tx.currency).toUpperCase() !== 'ZAR') throw bad('The payment amount does not match this booking. Please contact support.');
  const entry = recordCardPayment(booking, { reference: tx.reference, amountCents: amount, provider: 'Paystack' }, journal);
  const payment = { id: id(), bookingId: booking.id, userId: booking.userId, provider: 'Paystack', reference: tx.reference, amount, status: 'paid', channel: tx.channel, cardLast4: /^\d{4}$/.test(tx.authorization?.last4) ? tx.authorization.last4 : '', paidAt: tx.paid_at || now(), createdAt: now() };
  const patch = { paymentStatus: 'paid', paymentReference: tx.reference, ...(booking.status === 'awaiting_payment' && { status: 'requested', history: [...booking.history, { status: 'requested', at: now(), note: 'Paid by card' }] }) };
  const result = await db.updateStrict('bookings', booking.id, patch, {
    when: { status: booking.status, paymentStatus: 'pending', pendingPaymentReference: tx.reference },
    inserts: [{ bucket: 'payments', doc: payment }, { bucket: 'ledger', doc: entry }],
  });
  if (!result) throw new HttpError(409, 'Payment state changed. Retry verification.');
  // A late success stays cancelled and reconciliation refunds the passenger.
  return result;
  });
}

/** A monthly plan's card payment succeeded: hold it in escrow and open the plan for drivers (or start it). */
export async function markPlanPaid(planIn, tx) {
  return withLock(`pay:${planIn.id}`, async () => {
    const plan = db.byId('plans', planIn.id);
    if (plan.paymentStatus === 'paid') return plan;
    if (!tx.reference || tx.reference !== plan.pendingPaymentReference) throw bad('Payment reference mismatch.');
    if (tx.status !== 'success') throw bad('This payment was not successful.');
    const amount = Number(tx.amount);
    if (amount !== cents(plan.pricing.total) || String(tx.currency).toUpperCase() !== 'ZAR') throw bad('The payment amount does not match this plan. Please contact support.');
    recordPlanPayment(plan, { reference: tx.reference, amountCents: amount });
    db.insert('payments', { id: id(), planId: plan.id, userId: plan.userId, provider: 'Paystack', reference: tx.reference, amount, status: 'paid', channel: tx.channel, cardLast4: /^\d{4}$/.test(tx.authorization?.last4) ? tx.authorization.last4 : '', paidAt: tx.paid_at || now(), createdAt: now() });
    const next = plan.driverId ? 'active' : 'awaiting_driver';
    const updated = (await db.updateStrict('plans', plan.id, { paymentStatus: 'paid', paymentReference: tx.reference, status: plan.status === 'awaiting_payment' ? next : plan.status, history: planHistory(plan, next, 'Paid by card') },
      { when: { paymentStatus: ['pending', null] } })) || db.byId('plans', plan.id);
    if (updated.status === 'awaiting_driver') (await import('./plans.js')).notifyDriversOfPlan(updated);
    notify(plan.userId, `Payment received for ${plan.ref}`, `R${plan.pricing.total.toFixed(2)} for your ${PLAN_KINDS[plan.kind].toLowerCase()} from ${plan.startDate} to ${plan.endDate}. Unused days are refunded at month end.`, 'plans');
    return updated;
  });
}

router.post('/payments/bookings/:id/checkout', requireAuth, wrap(async (req, res) => {
  await withLock('pay:' + req.params.id, async () => {
  if (!paystack.paystackEnabled()) throw bad('Card payments are not available yet. Please choose cash.');
  const found = await db.byIdFresh('bookings', req.params.id);
  const booking = found?.userId === req.user.id ? found : undefined;
  if (!booking) throw new HttpError(404, 'Booking not found.');
  if (booking.paymentStatus === 'paid') throw bad('This booking is already paid.');
  if (booking.status !== 'awaiting_payment') throw bad('This booking does not need a card payment.');
  const reference = booking.pendingPaymentReference || `${booking.ref}-${Date.now().toString(36)}`;
  const authorizationUrl = await checkout('bookings', booking, {
    email: req.user.email, amountCents: cents(booking.fare), reference,
    callbackUrl: `${PUBLIC_URL() || `${req.protocol}://${req.get('host')}`}/?payment_ref=${encodeURIComponent(reference)}`,
    metadata: { bookingId: booking.id, bookingRef: booking.ref, userId: req.user.id },
  });
  res.json({ authorizationUrl, reference });
  }, { ttlMs: 45000 });
}));

router.get('/payments/verify/:reference', requireAuth, wrap(async (req, res) => {
  const ref = String(req.params.reference);
  const found = (await db.faultIn('bookings', 'pendingPaymentReference', ref)) || (await db.faultIn('bookings', 'paymentReference', ref));
  const booking = found?.userId === req.user.id ? found : undefined;
  if (!booking) {
    const gb = db.find('groupBookings', (x) => (x.pendingPaymentReference === ref || (x.payments || []).some((p) => p.reference === ref)) && x.userId === req.user.id);
    if (gb) {
      if ((gb.payments || []).some((p) => p.reference === ref)) return res.json({ groupBookingId: gb.id, paid: true });
      const { markTravelPaid } = await import('../travelService.js');
      const updated = await markTravelPaid(gb, await paystack.verify(ref));
      return res.json({ groupBookingId: updated.id, paid: ['paid', 'deposit_paid'].includes(updated.status) });
    }
    const plan = db.find('plans', (p) => (p.pendingPaymentReference === ref || p.paymentReference === ref) && p.userId === req.user.id);
    if (!plan) throw new HttpError(404, 'Payment not found.');
    if (plan.paymentStatus === 'paid') return res.json({ planId: plan.id, paid: true });
    const updated = await markPlanPaid(plan, await paystack.verify(ref));
    return res.json({ planId: updated.id, paid: true });
  }
  if (booking.paymentStatus === 'paid') return res.json({ booking, paid: true });
  const tx = await paystack.verify(ref);
  const updated = await markPaid(booking, tx);
  res.json({ booking: updated, paid: true });
}));

/** Paystack webhook. Needs the raw body to check the signature, so it is mounted before express.json(). */
export function paystackWebhook() {
  const r = Router();
  r.post('/payments/paystack/webhook', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
    const raw = req.body instanceof Buffer ? req.body : Buffer.from('');
    if (!paystack.webhookValid(raw, req.get('x-paystack-signature'))) return res.status(401).end();

    try {
      const event = JSON.parse(raw.toString('utf8'));
      if (event.event !== 'charge.success') return res.sendStatus(200);
      const ref = event.data?.reference;
      if (!ref || typeof ref !== 'string') return res.sendStatus(400);
      const booking = (await db.faultIn('bookings', 'pendingPaymentReference', ref)) || (await db.faultIn('bookings', 'paymentReference', ref));
      if (booking) await markPaid(booking, event.data);
      else {
        const plan = db.find('plans', (p) => p.pendingPaymentReference === ref || p.paymentReference === ref);
        if (plan) await markPlanPaid(plan, event.data);
        const gb = !plan && db.find('groupBookings', (x) => x.pendingPaymentReference === ref || x.payments?.some(p => p.reference === ref));
        if (gb) await (await import('../travelService.js')).markTravelPaid(gb, event.data);
        if (!gb && !plan) await unmatched(event.data);
      }
      await db.flush();
      res.sendStatus(200);
    } catch { res.sendStatus(503); }
  });
  return r;
}

/** Refund a paid booking that was cancelled before the trip. Called from the cancel route. */
export async function refundBooking(input) {
  return withLock('pay:' + input.id, async () => {
    let b = await db.byIdFresh('bookings', input.id);
    if (b.status !== 'cancelled' || !['paid', 'refund_pending'].includes(b.paymentStatus)) return b;
    if (b.planId) return db.updateStrict('bookings', b.id, { paymentStatus: 'plan_refund' });
    if (b.paymentStatus === 'refund_pending' && !b.refundRef) return b; // legacy, reconcile manually
    const amount = cents(b.fare);
    const first = !b.refundRef;
    if (first) b = await db.updateStrict('bookings', b.id, {
      paymentStatus: 'refund_pending', refundStartedAt: now(), refundRef: 'drop-' + b.id,
    }, { when: { paymentStatus: 'paid', status: 'cancelled' } });
    if (!b) throw bad('Refund state changed.');
    let refund;
    try {
      if (!first) {
        const matches = await paystack.lookupRefund(b.refundRef);
        if (!Array.isArray(matches)) return b;
        refund = matches.find(x => x.reference === b.refundRef);
        if (!refund && matches.length) return b;
      }
      refund ||= await paystack.refund(b.paymentReference, amount, b.refundRef);
    } catch {
      return db.updateStrict('bookings', b.id, { refundState: 'unknown' });
    }
    if (refund?.reference !== b.refundRef || Number(refund.amount) !== amount || refund.currency !== 'ZAR' ||
        (refund.transaction?.reference && refund.transaction.reference !== b.paymentReference))
      return db.updateStrict('bookings', b.id, { refundState: 'review' });
    if (refund.status !== 'processed') return db.updateStrict('bookings', b.id, { refundState: refund.status });
    const entry = recordRefund(b, { reference: b.paymentReference, amountCents: amount }, journal);
    return db.updateStrict('bookings', b.id, { paymentStatus: 'refunded', refundState: 'processed', refundedAt: now() },
      { when: { paymentStatus: 'refund_pending' }, inserts: [{ bucket: 'ledger', doc: entry }] });
  }, { ttlMs: 60000 });
}

/* ---------------- Driver wallet ---------------- */
function walletRef(user) {

  const ref = `7${String(nextNumber('wallet')).slice(-10).padStart(10, '0')}`; // 11-digit wallet reference shared with Paymentology

  return ref;
}
const maskAcc = (n) => (n ? `•••• ${String(n).slice(-4)}` : '');
const publicCard = (c) => c && ({ id: c.id, programme: c.programme, network: c.network, stages: c.stages, controls: c.controls,
  maskedNumber: '**** **** **** ' + String(c.maskedNumber || '').slice(-4), validDate: c.validDate, status: c.status, type: c.type, issuedAt: c.issuedAt, sandbox: c.sandbox, stopReason: c.stopReason || null });

router.get('/wallet/statement', driverOnly, wrap(async (req,res) => {
  const month = String(req.query.month || localDate().slice(0,7));
  res.json({ month, currency: 'ZAR', transactions: await statementMonth(req.user.id, month) });
}));

router.get('/wallet', driverOnly, wrap(async (req, res) => {
  const u = db.byId('users', req.user.id);
  const card = db.all('cards').filter((c) => c.userId === u.id && c.status !== 'retired').pop();
  const spendToday = db.filter('cardEvents', (e) => e.userId === u.id && e.method === 'Deduct' && e.approved && e.createdAt >= midnight()).reduce((s, e) => s + e.amount - (e.reversed || 0), 0);
  const tx = (await statement(walletAccount(u.id), 100)).map((t) => ({ ...t, amount: rands(t.amount) }));
  const declined = db.filter('cardEvents', (e) => e.userId === u.id && e.method === 'Deduct' && e.approved === false).slice(-10).reverse()
    .map((e) => ({ id: e.id, merchant: e.merchant, amount: rands(e.amount), reason: declineText(e.resultCode), createdAt: e.createdAt }));
  res.json({
    earnings: await insights(u.id), frequency: u.frequency || 'manual',
    balance: rands(walletBalance(u.id)),
    pendingWithdrawals: rands(db.filter('withdrawals', (w) => w.userId === u.id && w.status === 'requested').reduce((s, w) => s + w.amount, 0)),
    transactions: tx,
    declined,
    card: publicCard(card),
    cardProgramme: { products: issuer.products(), enabled: cardsEnabled(), sandbox: isSandbox(), name: PTY.programme, limits: { perTransaction: rands(POLICY.maxTransaction), daily: rands(POLICY.dailyLimit), spentToday: rands(spendToday), atm: POLICY.allowAtm } },
    bankAccount: u.bankAccount ? { holder: u.bankAccount.holder, bank: u.bankAccount.bank, branchCode: u.bankAccount.branchCode, accountType: u.bankAccount.accountType, masked: u.bankAccount.masked, holdUntil: u.bankAccount.holdUntil || null } : null,
    withdrawals: db.filter('withdrawals', (w) => w.userId === u.id).slice(-20).reverse().map(({ accountEnc, ...w }) => ({ ...w, amount: rands(w.amount), fee: rands(w.fee) })),
    rules: { minWithdrawal: rands(WITHDRAWAL.min), withdrawalFee: rands(WITHDRAWAL.fee), cashDebtLimit: rands(WITHDRAWAL.cashDebtLimit) },
    banks: BANKS,
  });
}));

router.put('/wallet/bank-account', driverOnly, sensitive, wrap(async (req, res) => {
  const b = req.body || {};
  if (!isDemoUser(req.user) && !(await checkPassword(String(b.currentPassword || ''), req.user.passwordHash))) throw bad('Enter your DROP password to change your bank account.');
  const previous = db.byId('users', req.user.id).bankAccount;
  const accountNumber = String(b.accountNumber || '').replace(/\s/g, '');
  if (!/^\d{6,16}$/.test(accountNumber)) throw bad('Account numbers contain 6 to 16 digits.');
  const branchCode = String(b.branchCode || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(branchCode)) throw bad('Branch codes have 6 digits (use your bank’s universal branch code).');
  const holder = str(b.holder, 'Account holder name', { min: 3, max: 100 });
  const v = getVerification(req.user.id); recompute(v);
  const legal = (v.profile?.legalName || '').toLowerCase().replace(/[^a-z]/g, '');
  const holderKey = holder.toLowerCase().replace(/[^a-z]/g, '');
  const bankAccount = { holder, bank: oneOf(b.bank, BANKS, 'Bank'), branchCode, accountType: oneOf(b.accountType || 'Cheque', ['Cheque', 'Savings', 'Transmission'], 'Account type'), accountEnc: encryptText(accountNumber), masked: maskAcc(accountNumber), nameMatchesId: Boolean(legal && legal.slice(-6) && holderKey.includes(legal.slice(-6))), updatedAt: now(), holdUntil: (previous || process.env.NODE_ENV === 'production') && !isDemoUser(req.user) ? new Date(Date.now() + BANK_HOLD_H() * 3_600_000).toISOString() : null };
  audit(req.user, previous ? 'bank_account_changed' : 'bank_account_added', req.user.id, { bank: bankAccount.bank, account: bankAccount.masked });
  await db.updateStrict('users', req.user.id, { bankAccount, frequency: 'manual', bankVersion: id() });
  db.insert('notifications', { id: id(), userId: req.user.id, title: 'Bank account updated', body: `Withdrawals will now go to ${bankAccount.bank} ${bankAccount.masked}. If this wasn’t you, contact support immediately.`, link: 'wallet', read: false, createdAt: now() });
  res.json({ bankAccount: { holder, bank: bankAccount.bank, branchCode, accountType: bankAccount.accountType, masked: bankAccount.masked, holdUntil: bankAccount.holdUntil } });
}));

router.post('/wallet/withdrawals', driverOnly, sensitive, wrap(async (req, res) => {
  // One withdrawal at a time per wallet, across every server, against the latest balance.
  const result = await withLock('card-auth', () => withdraw(req.user.id, req.body?.amount));
  res.status(201).json(result);
}));

async function withdraw(userId, requested, cycle = null) {
  const u = db.byId('users', userId);
  if (process.env.NODE_ENV === 'production' && !u.mfa?.enabledAt) throw bad('Two-step sign-in is required.');
  if (u.disabled) throw bad('Account disabled.');
  if (u.verificationStatus !== 'verified') throw bad('Your account must be verified before you can withdraw.');
  if (!u.bankAccount) throw bad('Add your bank account first.');
  if (u.bankAccount.holdUntil && Date.parse(u.bankAccount.holdUntil) > Date.now()) throw bad(`For your security, withdrawals to a newly changed bank account start ${new Date(u.bankAccount.holdUntil).toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}.`);
  const amount = cents(requested);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount < WITHDRAWAL.min) throw bad(`The minimum withdrawal is R ${rands(WITHDRAWAL.min)}.`);
  const total = amount + WITHDRAWAL.fee;
  if (total > walletBalance(u.id)) throw bad(`You can withdraw up to R ${rands(Math.max(0, walletBalance(u.id) - WITHDRAWAL.fee)).toFixed(2)}.`);
  if (db.find('withdrawals', (w) => w.userId === u.id && w.status === 'requested' && Date.now() - Date.parse(w.createdAt) < 60_000)) throw bad('Please wait a minute before requesting another withdrawal.');
  const w = { cycle,
    id: id(), ref: nextRef('withdrawal', 'WDR'), userId: u.id, amount, fee: WITHDRAWAL.fee, status: 'requested',
    bank: u.bankAccount.bank, branchCode: u.bankAccount.branchCode, accountType: u.bankAccount.accountType, holder: u.bankAccount.holder, masked: u.bankAccount.masked, accountEnc: u.bankAccount.accountEnc,
    createdAt: now(),
  };
  const entry = journal({ type: 'withdrawal.requested', key: `wdr:${w.id}`, memo: `Withdrawal ${w.ref} to ${w.bank} ${w.masked}`, meta: { userId: u.id, withdrawalId: w.id },
    lines: [{ account: walletAccount(u.id), dr: total }, { account: 'payouts_pending', cr: amount }, { account: 'fees', cr: WITHDRAWAL.fee }] });
  const changed = await db.updateStrict('users', userId, { lastPayoutRequest: w.id }, {
    when: { bankVersion: u.bankVersion ?? null, ...(cycle && { frequency: u.frequency }) },
    inserts: [{ bucket: 'withdrawals', doc: w }, { bucket: 'ledger', doc: entry }]
  });
  if (!changed) throw bad('Your payout destination changed. Review it and retry.');
  const { accountEnc, ...safe } = w;
  return { withdrawal: { ...safe, amount: rands(amount), fee: rands(w.fee) }, balance: rands(walletBalance(u.id)) };
}

router.put('/wallet/schedule', driverOnly, sensitive, wrap(async (req,res) => {
  const frequency = oneOf(req.body?.frequency, ['manual','daily','weekly'], 'Schedule');
  const u = req.user;
  if (frequency !== 'manual' && (!u.bankAccount || u.verificationStatus !== 'verified')) throw bad('Verify and add a bank first.');
  const saved = await db.updateStrict('users', u.id, { frequency }, { when: { bankVersion: u.bankVersion ?? null } });
  if (!saved) throw bad('Review the new bank destination first.');
  audit(u, 'payout_schedule', u.id, { frequency });
  res.json({ frequency });
}));

// The leader queues an EFT request. A bank receipt is still required to mark it paid.
export async function scheduledPayouts(time = Date.now()) {
  if (settings().scheduledEftPaused) return;
  const cycle = localDate(time);
  if (new Date(time + 7200000).getUTCHours() < 6) return;
  for (const driver of db.filter('users', u => u.role === 'driver' && ['daily','weekly'].includes(u.frequency))) {
    await withLock('card-auth', async () => {
      const u = db.byId('users', driver.id);
      if (settings().scheduledEftPaused || !['daily','weekly'].includes(u.frequency) || (u.frequency === 'weekly' && new Date(cycle).getUTCDay() !== 1)) return;
      if ((process.env.NODE_ENV === 'production' && !u.mfa?.enabledAt) || !u.bankAccount || u.disabled || u.verificationStatus !== 'verified' || Date.parse(u.bankAccount.holdUntil) > time) return;
      if (db.find('withdrawals', w => w.userId === u.id && (w.cycle === cycle || w.status === 'requested'))) return;
      const amount = walletBalance(u.id) - WITHDRAWAL.fee;
      if (amount >= WITHDRAWAL.min) await withdraw(u.id, rands(amount), cycle);
    });
  }
}

/* ---------------- Driver card (Paymentology) ---------------- */
function myCard(userId) {
  const card = db.all('cards').filter((c) => c.userId === userId && c.status !== 'retired').pop();
  if (!card) throw new HttpError(404, 'You do not have a DROP card yet.');
  return card;
}

router.post('/wallet/card', driverOnly, sensitive, wrap(async (req, res) => {
  await withLock('issue:' + req.user.id, async () => {
    const u = db.byId('users', req.user.id);
    if (db.find('cards', c => c.userId === u.id && c.status !== 'retired')) throw bad('You already have a card.');
    const verification = getVerification(u.id);
    recompute(verification);
    const request = issuer.application(req.body, verification);
    const reference = walletRef(u);
    const result = await issuer.issue(request, reference);
    const card = await db.insertStrict('cards', {
      id: id(), userId: u.id, reference, ...result, type: request.product.type, network: request.product.network,
      consentAt: request.consentAt, terms: request.product.version, programme: PTY.programme,
      status: 'inactive', sandbox: true, issuedAt: now(),
    });
    audit(u, 'card.sandbox_issued', card.id, { product: request.product.code, terms: card.terms });
    notify(u.id, 'Sandbox card issued', 'Activate your simulated card in Driver Cards.', 'wallet');
    res.status(201).json({ card: publicCard(card) });
  });
}));

router.post('/wallet/card/:action', driverOnly, sensitive, wrap(async (req, res) => {
  await withLock('card-control:' + req.user.id, async () => {
  const action = oneOf(req.params.action, ['activate','controls','freeze', 'unfreeze', 'report'], 'Action');
  const card = myCard(req.user.id);
  if (!cardsEnabled() || card.sandbox !== isSandbox()) throw bad('Issuer connection unavailable.');
  if (action === 'activate') {
    if (!issuer.simulator() || card.status !== 'inactive' || req.user.verificationStatus !== 'verified') throw bad('Activation unavailable.');
    const changed = await db.updateStrict('cards', card.id, { status: 'active', stages: [...card.stages, 'Activated'] }, { when: { status: 'inactive' } });
    if (!changed) throw bad('Card changed.');
    audit(req.user, 'card.sandbox_activated', card.id);
    return res.json({ card: publicCard(changed) });
  }
  if (action === 'controls') {
    if (!issuer.simulator() || !['active','frozen'].includes(card.status)) throw bad('Controls unavailable.');
    const { atm, online, international, limit } = req.body || {};
    if (![atm,online,international].every(x => typeof x === 'boolean')) throw bad('Select valid controls.');
    const controls = { atm, online, international, limit: int(cents(limit), 'Purchase limit', { min: 1, max: POLICY.maxTransaction }) };
    audit(req.user, 'card.controls', card.id, controls);
    return res.json({ card: publicCard(await db.updateStrict('cards', card.id, { controls })) });
  }
  if (action === 'freeze') {
    if (card.status !== 'active') throw bad('Only an active card can be frozen.');
    const r = await pty.stopCard({ reference: card.reference, cardIdentifier: card.cardIdentifier, reasonID: 3, note: 'Frozen by cardholder' });
    if (r.resultCode !== 1) throw new HttpError(502, r.resultText || 'Could not freeze the card.');
    return res.json({ card: publicCard(db.update('cards', card.id, { status: 'frozen', stopReason: 3 })) });
  }
  if (action === 'unfreeze') {
    if (card.status !== 'frozen') throw bad('This card is not frozen.');
    const r = await pty.unstopCard({ reference: card.reference, cardIdentifier: card.cardIdentifier, note: 'Unfrozen by cardholder' });
    if (r.resultCode !== 1) throw new HttpError(502, r.resultText || 'Could not unfreeze the card.');
    return res.json({ card: publicCard(db.update('cards', card.id, { status: 'active', stopReason: null })) });
  }
  const reason = oneOf(req.body?.reason, ['lost', 'stolen', 'fraud'], 'Reason');
  const reasonID = { lost: 1, stolen: 2, fraud: 7 }[reason];
  const r = await pty.stopCard({ reference: card.reference, cardIdentifier: card.cardIdentifier, reasonID, note: `Reported ${reason} by cardholder` });
  if (r.resultCode !== 1) throw new HttpError(502, r.resultText || 'Could not stop the card.');
  await db.updateStrict('cards', card.id, { status: 'retired', stopReason: reasonID, stoppedAt: now() });
  db.insert('tickets', { id: id(), ref: nextRef('ticket', 'SUP'), userId: req.user.id, role: 'driver', type: 'Account', priority: reason === 'fraud' ? 'urgent' : 'normal', bookingRef: '', message: `DROP card ${card.maskedNumber} reported ${reason}. Card stopped permanently; replacement requested.`, status: 'open', replies: [], createdAt: now() });
  res.json({ card: null, message: 'Your card has been stopped permanently. You can order a replacement now.' });
  }, { ttlMs: 45000 });
}));

/* ---------------- Finance ---------------- */
router.get('/finance/overview', finance, wrap(async (_req, res) => {
  const tb = trialBalance();
  const wallets = tb.accounts.filter((a) => a.account.startsWith('wallet:'));
  const since = midnight();
  const spend = db.filter('cardEvents', (e) => e.method === 'Deduct' && e.approved && e.createdAt >= since);
  res.json({
    earnings: await insights(),
    exceptions: db.filter('bookings', b => b.paymentStatus === 'refund_pending' || (b.status === 'completed' && !b.settledAt))
      .map(b => ({ ref: b.ref, issue: b.refundState || b.paymentStatus, at: b.refundStartedAt || b.createdAt })),
    failures: db.filter('withdrawals', w => w.status === 'rejected').length,
    issued: db.all('cards').length,
    declined: db.filter('cardEvents', e => e.approved === false).length,
    balanced: tb.balanced,
    pool: rands(balance('pool')),
    escrow: rands(balance('escrow')),
    driverWallets: rands(wallets.reduce((s, a) => s + a.balance, 0)),
    driversInDebt: wallets.filter((a) => a.balance < 0).length,
    fees: rands(balance('fees')),
    cardSettlement: rands(balance('card_settlement')),
    payoutsPending: rands(balance('payouts_pending')),
    businessReceivable: rands(balance('receivable:business')),
    cardSpendToday: rands(spend.reduce((s, e) => s + e.amount - (e.reversed || 0), 0)),
    cardTransactionsToday: spend.length,
    activeCards: db.filter('cards', (c) => c.status === 'active').length,
    withdrawalsRequested: db.filter('withdrawals', (w) => w.status === 'requested').length,
    providers: { paystack: paystack.paystackMode(), paymentology: PTY.mode, cardsEnabled: cardsEnabled() },
    accounts: tb.accounts.filter((a) => !a.account.startsWith('wallet:')).map((a) => ({ ...a, balance: rands(a.balance) })),
  });
}));

router.get('/finance/withdrawals', finance, (req, res) => {
  const status = req.query.status ? String(req.query.status) : null;
  const names = Object.fromEntries(db.all('users').map((u) => [u.id, u.name]));
  res.json({ withdrawals: db.filter('withdrawals', (w) => !status || w.status === status).slice().reverse().map(({ accountEnc, ...w }) => ({ ...w, driver: names[w.userId], amount: rands(w.amount), fee: rands(w.fee) })) });
});

/** Bank payment file for requested withdrawals (contains full account numbers: finance only, audited). */
router.get('/finance/withdrawals.csv', finance, requireStepUp, (req, res) => {
  const rows = db.filter('withdrawals', (w) => w.status === 'requested');
  audit(req.user, 'finance.payment_file_exported', 'withdrawals', { count: rows.length });
  const esc = (v) => `"${String(v).replace(/^([\s]*[=+@-])/, "'$1").replace(/"/g, '""')}"`;
  const lines = [['Reference', 'Account holder', 'Bank', 'Branch code', 'Account type', 'Account number', 'Amount (ZAR)', 'Beneficiary reference'].map(esc).join(',')];
  for (const w of rows) lines.push([w.ref, w.holder, w.bank, w.branchCode, w.accountType, decryptText(w.accountEnc), rands(w.amount).toFixed(2), `DROP ${w.ref}`].map(esc).join(','));
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="drop-payouts-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(lines.join('\n'));
});

router.post('/finance/withdrawals/:id/:action', finance, sensitive, wrap(async (req, res) => {
  const w = db.byId('withdrawals', req.params.id);
  if (!w) throw new HttpError(404, 'Withdrawal not found.');
  if (w.status !== 'requested') throw bad(`This withdrawal is already ${w.status}.`);
  const action = oneOf(req.params.action, ['paid', 'reject'], 'Action');
  async function finish(entry, patch, notice) {
    const done = await db.updateStrict('withdrawals', w.id, patch, { when: { status: 'requested' },
      inserts: [{ bucket: 'ledger', doc: entry }, { bucket: 'notifications', doc: notice }] });
    if (!done) throw new HttpError(409, 'Another operator already processed this request.');
  }
  if (action === 'paid') {
    const bankReference = str(req.body?.bankReference, 'Bank payment reference', { min: 3, max: 60 });
    const entry = journal({ type: 'withdrawal.paid', key: `wdr-paid:${w.id}`, memo: `Withdrawal ${w.ref} paid · ${bankReference}`, meta: { userId: w.userId, withdrawalId: w.id, bankReference }, actor: req.user.email,
      lines: [{ account: 'payouts_pending', dr: w.amount }, { account: 'pool', cr: w.amount }] });
    await finish(entry, { status: 'paid', bankReference, paidAt: now(), processedBy: req.user.name }, { id: id(), userId: w.userId, title: 'Withdrawal paid', body: `R ${rands(w.amount).toFixed(2)} was sent to ${w.bank} ${w.masked}. Reference ${bankReference}.`, link: 'wallet', read: false, createdAt: now() });
  } else {
    const reason = str(req.body?.reason, 'Reason', { min: 5, max: 200 });
    const entry = journal({ type: 'withdrawal.rejected', key: `wdr-rej:${w.id}`, memo: `Withdrawal ${w.ref} returned to wallet`, meta: { userId: w.userId, withdrawalId: w.id }, actor: req.user.email,
      lines: [{ account: 'payouts_pending', dr: w.amount }, { account: 'fees', dr: w.fee }, { account: walletAccount(w.userId), cr: w.amount + w.fee }] });
    await finish(entry, { status: 'rejected', reason, processedBy: req.user.name, processedAt: now() }, { id: id(), userId: w.userId, title: 'Withdrawal returned to your wallet', body: reason, link: 'wallet', read: false, createdAt: now() });
  }
  audit(req.user, `finance.withdrawal_${action}`, w.userId, { ref: w.ref, amount: rands(w.amount) });
  res.json({ ok: true });
}));

router.get('/finance/ledger', finance, wrap(async (req, res) => {
  const account = req.query.account ? String(req.query.account) : 'pool';
  res.json({ account, balance: rands(balance(account)), entries: (await statement(account, 300)).map((e) => ({ ...e, amount: rands(e.amount) })) });
}));

// Whole journal (or ?from=YYYY-MM-DD&to=YYYY-MM-DD), streamed in batches so a big ledger never sits in memory.
router.get('/finance/journal.csv', finance, wrap(async (req, res) => {
  const day = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);
  const from = day(req.query.from) || '0000', to = day(req.query.to) ? `${day(req.query.to)}T99` : '9999';
  audit(req.user, 'finance.journal_exported', 'ledger', { from, to });
  const esc = (v) => `"${String(v ?? '').replace(/^([\s]*[=+@-])/, "'$1").replace(/"/g, '""')}"`;
  const rows = (t) => t.lines.map((l) => [t.createdAt, t.id, t.type, t.memo, l.account, (l.dr / 100).toFixed(2), (l.cr / 100).toFixed(2)].map(esc).join(',')).join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', `attachment; filename="drop-journal-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.write('Date,Entry,Type,Memo,Account,Debit,Credit');
  if (!db.usingPostgres()) {
    for (const t of db.all('ledger')) if (t.createdAt >= from && t.createdAt < to) res.write(`\n${rows(t)}`);
    return res.end();
  }
  let after = ['', ''];
  for (;;) {
    const batch = await db.sql(`select id, data from drop_docs where collection = 'ledger' and not deleted and data->>'createdAt' >= $1 and data->>'createdAt' < $2
      and (data->>'createdAt', id) > ($3, $4) order by data->>'createdAt', id limit 2000`, [from, to, after[0], after[1]]);
    for (const r of batch) res.write(`\n${rows(r.data)}`);
    if (batch.length < 2000) break;
    after = [batch.at(-1).data.createdAt, batch.at(-1).id];
  }
  res.end();
}));

router.get('/finance/cards', finance, (_req, res) => {
  const names = Object.fromEntries(db.all('users').map((u) => [u.id, u.name]));
  res.json({ cards: db.all('cards').slice().reverse().map((c) => ({ ...publicCard(c), driver: names[c.userId], userId: c.userId, balance: rands(walletBalance(c.userId)) })) });
});

router.get('/finance/card-transactions', finance, (_req, res) => {
  const names = Object.fromEntries(db.all('users').map((u) => [u.id, u.name]));
  res.json({ events: db.filter('cardEvents', (e) => e.method !== 'Balance').slice(-300).reverse().map((e) => ({ id: e.id, method: e.method, driver: names[e.userId] || '—', merchant: e.merchant, category: e.category, mcc: e.mcc, amount: rands(e.amount), reversed: rands(e.reversed || 0), resultCode: e.resultCode, approved: e.approved, reason: e.approved === false ? declineText(e.resultCode) : '', createdAt: e.createdAt })) });
});

router.post('/finance/cards/:id/stop', finance, wrap(async (req, res) => {
  const card = db.byId('cards', req.params.id);
  if (!card) throw new HttpError(404, 'Card not found.');
  const r = await pty.stopCard({ reference: card.reference, cardIdentifier: card.cardIdentifier, reasonID: 7, note: str(req.body?.note, 'Note', { optional: true, max: 200 }) || 'Stopped by DROP finance' });
  if (r.resultCode !== 1) throw new HttpError(502, r.resultText || 'Could not stop the card.');
  db.update('cards', card.id, { status: 'stopped', stopReason: 7, stoppedAt: now(), stoppedBy: req.user.name });
  audit(req.user, 'finance.card_stopped', card.userId, { card: card.maskedNumber });
  res.json({ ok: true });
}));

/** Reconciliation: record money that actually moved in the bank. */
router.post('/finance/reconcile', finance, sensitive, wrap(async (req, res) => {
  const kind = oneOf(req.body?.kind, ['card_settlement_paid', 'business_payment_received'], 'Type');
  const amount = cents(req.body?.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw bad('Enter a positive amount.');
  const reference = str(req.body?.reference, 'Bank reference', { min: 3, max: 80 });
  const lines = kind === 'card_settlement_paid'
    ? [{ account: 'card_settlement', dr: amount }, { account: 'pool', cr: amount }]
    : [{ account: 'pool', dr: amount }, { account: 'receivable:business', cr: amount }];
  const entry = post({ type: `reconcile.${kind}`, key: `recon:${kind}:${reference}`, memo: `${kind === 'card_settlement_paid' ? 'Card scheme settlement paid' : 'Business account payment received'} · ${reference}`, lines, meta: { reference }, actor: req.user.email });
  audit(req.user, `finance.${kind}`, 'ledger', { amount: rands(amount), reference });
  res.json({ entry });
}));

/** Sandbox only: send a correctly signed Remote API call through the real handler, as Paymentology would. */
router.post('/finance/simulate-card', finance, wrap(async (req, res) => {
  if (!isSandbox()) throw new HttpError(403, 'The card simulator is only available in sandbox mode.');
  const card = db.find('cards', (c) => c.id === req.body?.cardId);
  if (!card) throw new HttpError(404, 'Card not found.');
  const method = oneOf(req.body?.method || 'Deduct', ['Deduct', 'DeductReversal', 'Balance'], 'Method');
  const amount = int(Math.round(Number(req.body?.amount || 0) * 100), 'Amount', { min: 0, max: 10_000_000 });
  const merchant = str(req.body?.merchant, 'Merchant', { optional: true, max: 40 }) || 'ENGEN CAPE TOWN CBD      ZA';
  const mcc = /^\d{4}$/.test(String(req.body?.mcc)) ? String(req.body.mcc) : '5541';
  const tId = String(req.body?.transactionID || Date.now() % 1_000_000);
  const date = xmlDate();
  const channel = oneOf(req.body.channel || 'POS', ['POS','Online','ATM','International','Contactless','Recurring'], 'Channel');
  const klv = buildKlv({ '026': mcc, '250': channel, '049': '710' });
  let params;
  if (method === 'Deduct') params = [terminalId(), card.reference, amount, merchant, channel === 'ATM' ? '01' : '00', klv, tId, date];
  else if (method === 'DeductReversal') params = [terminalId(), card.reference, amount, merchant, '', String(req.body?.referenceID || ''), date, tId, date];
  else params = [terminalId(), card.reference, merchant, klv, tId, date];
  const typed = params.map((v) => (typeof v === 'number' ? { type: 'int', value: v } : { type: v === date ? 'dateTime.iso8601' : 'string', value: v }));
  const xml = buildCall(method, [...typed, { type: 'string', value: checksum(method, params) }]);
  const out = await withLock('card-auth', () => handleRemote(xml, req.ip));
  res.json({ request: xml, response: out.response, explanation: out.response.resultCode === 1 ? 'Approved' : declineText(out.response.resultCode) });
}));

export default router;
