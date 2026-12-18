import { db } from '../db.js';
import { cents, rands, walletAccount } from './ledger.js';
import { bad } from '../validate.js';

const offset = 7200000;
const day = 86400000;
export const localDate = (time = Date.now()) => new Date(time + offset).toISOString().slice(0, 10);
export const midnight = () => new Date(Date.parse(localDate()) - offset).toISOString();
const dateOf = b => localDate(Date.parse(b.completedAt || b.settledAt || b.createdAt));
const net = b => cents(b.fare) - cents(b.driverServiceFee);

// Include archived bookings. Cash is earned but never credited a second time.
export async function insights(userId, time = Date.now()) {
  const today = localDate(time);
  const week = localDate(time - ((new Date(today).getUTCDay() + 6) % 7) * day);
  const month = today.slice(0, 7);
  const days = Array.from({ length: 7 }, (_, i) => ({ date: localDate(time - (6-i)*day), amount: 0 }));
  const mine = b => !userId || b.driverId === userId;
  const totals = { today: 0, week: 0, month: 0, lifetime: 0, awaiting: 0, pending: 0, withdrawals: 0, spending: 0 };
  const add = (date, amount, settled) => {
    if (!settled) { totals.awaiting += amount; return; }
    totals.lifetime += amount;
    if (date === today) totals.today += amount;
    if (date >= week && date <= today) totals.week += amount;
    if (date.startsWith(month)) totals.month += amount;
    const bar = days.find(x => x.date === date);
    if (bar) bar.amount += amount;
  };
  if (db.usingPostgres()) {
    const rows = await db.sql(`select
      ((coalesce(data->>'completedAt',data->>'settledAt',data->>'createdAt'))::timestamptz at time zone 'Africa/Johannesburg')::date::text as day,
      (data->>'settledAt' is not null) as settled,
      sum(round((data->>'fare')::numeric*100)-round((data->>'driverServiceFee')::numeric*100)) as amount
      from drop_docs where collection='bookings' and not deleted and data->>'status'='completed'
      and ($1::text is null or data->>'driverId'=$1) group by 1,2`, [userId || null]);
    for (const row of rows) add(row.day, Number(row.amount), row.settled);
  } else {
    for (const b of db.all('bookings')) if (mine(b) && b.status === 'completed') add(dateOf(b), net(b), b.settledAt);
  }
  for (const b of db.all('bookings')) if (mine(b) && ['accepted','arriving','in_progress'].includes(b.status)) totals.pending += net(b);
  for (const w of db.all('withdrawals')) if ((!userId || w.userId === userId) && w.status === 'paid') totals.withdrawals += w.amount;
  for (const e of db.all('cardEvents')) if ((!userId || e.userId === userId) && e.resultCode === 1 && ['Deduct','DeductAdjustment'].includes(e.method)) totals.spending += e.amount - (e.reversed || 0);
  return { currency: 'ZAR', ...Object.fromEntries(Object.entries(totals).map(([k,v]) => [k,rands(v)])), days: days.map(d => ({ ...d, amount: rands(d.amount) })) };
}

export async function statementMonth(userId, month) {
  if (!/^20\d\d-(0[1-9]|1[012])$/.test(month)) throw bad('Choose a valid statement month.');
  const account = walletAccount(userId);
  const from = new Date(month + '-01T00:00:00+02:00');
  const until = new Date(Date.UTC(Number(month.slice(0,4)), Number(month.slice(5)), 1) - offset);
  const entries = db.usingPostgres() ? (await db.sql(`select data from drop_docs where collection='ledger' and not deleted
    and data->'lines' @> $1::jsonb and data->>'createdAt' >= $2 and data->>'createdAt' < $3 order by data->>'createdAt' desc`,
    [JSON.stringify([{ account }]),from.toISOString(),until.toISOString()])).map(r => r.data)
    : db.all('ledger').filter(t => t.createdAt >= from.toISOString() && t.createdAt < until.toISOString() && t.lines.some(l => l.account === account)).reverse();
  return entries.map(({ id, type, createdAt, memo, lines, meta }) => ({
    id, type, createdAt, memo, amount: rands(lines.filter(l => l.account === account).reduce((n,l) => n+(l.cr||0)-(l.dr||0),0)),
    net: meta?.earnings == null ? null : rands(meta.earnings)
  }));
}
