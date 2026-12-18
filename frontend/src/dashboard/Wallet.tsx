import { useCallback, useEffect, useState } from 'react';
import { api, money, type DropCard, type Wallet as WalletData } from '../lib/api';
import { useStepUp } from '../lib/stepUp';
import { Earnings, Statements } from './WalletInsights';
import { useAuth } from '../lib/auth';
import { button, outline, limeButton, input, Field, ErrorText, Icon, Spinner, StatusPill } from '../components/ui';
import { Loading, type Notify } from './common';

function CardFace({ card, programme }: { card: DropCard; programme: string }) {
  const frozen = card.status !== 'active';
  return <div className={`relative aspect-[1.586] w-full max-w-sm overflow-hidden rounded-2xl p-5 text-white shadow-xl transition ${frozen ? 'bg-[#4b5668]' : 'bg-navy'}`}>
    <svg className="absolute inset-0 h-full w-full" viewBox="0 0 340 214" preserveAspectRatio="none" aria-hidden="true"><path d="M-10 190 C 90 190 130 120 210 120 S 320 70 360 40" fill="none" stroke="#FF6B00" strokeWidth="3" opacity={frozen ? 0.4 : 0.9} /></svg>
    <div className="relative flex h-full flex-col justify-between">
      <div className="flex items-start justify-between"><img src="/brand/drop-logo-horizontal-dark.svg" alt="DROP" className="h-7" /><span className="text-[11px] font-semibold uppercase tracking-wider text-white/70">{card.network} · {card.type}</span></div>
      <div><p className="font-mono text-sm sm:text-lg sm:tracking-[3px]">{card.maskedNumber}</p><div className="mt-2 flex items-end justify-between text-[11px] text-white/70"><span>{programme}</span><span>VALID {card.validDate}</span></div></div>
    </div>
    {frozen && <span className="absolute right-4 top-12 rounded-full bg-white px-3 py-1 text-[11px] font-bold uppercase text-navy">{card.status === 'frozen' ? 'Frozen' : card.status}</span>}
  </div>;
}

export function WalletPanel({ notify }: { notify: Notify }) {
  const step = useStepUp();
  const { user } = useAuth();
  const [w, setW] = useState<WalletData | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState('');
  const [amount, setAmount] = useState('');
  const [editBank, setEditBank] = useState(false);
  const load = useCallback(async () => { try { setW(await api<WalletData>('/wallet')); } catch (e) { setError((e as Error).message); } }, []);
  useEffect(() => { void load(); const t = setInterval(load, 15000); return () => clearInterval(t); }, [load]);
  if (!w) return error ? <ErrorText>{error}</ErrorText> : <Loading />;
  const verified = user?.verificationStatus === 'verified';
  const maxOut = Math.max(0, w.balance - w.rules.withdrawalFee);

  const act = async (key: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(key); setError('');
    try { await step.guard(async () => { await fn(); notify(ok); await load(); }); } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  };

  return <div className="grid grid-cols-[minmax(0,1fr)] gap-6">
    <div className="grid gap-4 lg:grid-cols-3">
      <div className="rounded-2xl bg-navy p-6 text-white lg:col-span-2">
        <p className="text-[12px] font-bold uppercase tracking-[1.6px] text-orange">DROP wallet</p>
        <p className={`mt-2 font-display text-5xl font-extrabold tracking-tight ${w.balance < 0 ? 'text-[#ff9b9b]' : ''}`}>{money(w.balance)}</p>
        <p className="mt-2 text-sm text-[#c9d3e3]">{w.balance < 0 ? `You owe DROP service fees from cash trips. Card and business trips top this up automatically. Limit: ${money(w.rules.cashDebtLimit)}.` : 'Earnings from completed trips land here. Spend with your DROP card or withdraw to your bank.'}{w.pendingWithdrawals > 0 && ` ${money(w.pendingWithdrawals)} is on its way to your bank.`}</p>
        <div className="mt-5 grid min-[400px]:grid-cols-3 gap-3 text-[13px]"><div><span className="block text-[#8fa0b8]">Card limit / purchase</span><b>{money(w.cardProgramme.limits.perTransaction)}</b></div><div><span className="block text-[#8fa0b8]">Daily card limit</span><b>{money(w.cardProgramme.limits.daily)}</b></div><div><span className="block text-[#8fa0b8]">Spent today</span><b>{money(w.cardProgramme.limits.spentToday)}</b></div></div>
      </div>
      <div className="rounded-2xl border border-[#e3e8ef] p-5">
        <h4 className="font-display font-extrabold">Withdraw to bank</h4>
        {!verified ? <p className="mt-2 text-sm text-[#5b6b82]">Complete your verification to withdraw.</p> : !w.bankAccount ? <p className="mt-2 text-sm text-[#5b6b82]">Add your bank account below to withdraw.</p> : <>
          <p className="mt-1 text-[13px] text-[#5b6b82]">To {w.bankAccount.bank} {w.bankAccount.masked}. Paid by EFT, usually within 1 working day.{w.rules.withdrawalFee > 0 && ` Fee ${money(w.rules.withdrawalFee)}.`}</p>
          <div className="mt-3 flex flex-col gap-2 sm:flex-row"><input className={input} type="number" inputMode="decimal" min={w.rules.minWithdrawal} max={maxOut} step="0.01" placeholder={`R ${w.rules.minWithdrawal} – ${maxOut.toFixed(2)}`} value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Withdrawal amount" /><button className={`${button} shrink-0`} disabled={!!busy || !amount} onClick={() => act('wd', () => api('/wallet/withdrawals', { body: { amount: Number(amount) } }).then(() => setAmount('')), 'Withdrawal requested.')}>{busy === 'wd' ? <Spinner /> : 'Withdraw'}</button></div>
          <button className="mt-2 text-[12px] font-semibold underline" onClick={() => setAmount(maxOut.toFixed(2))}>Withdraw everything ({money(maxOut)})</button>
        </>}
      </div>
    </div>
    {step.dialog}
    <ErrorText>{error}</ErrorText>
    <Earnings wallet={w} />
    {w.bankAccount && <section className="rounded-2xl bg-grey p-5">
      <h4 className="font-display text-lg font-bold">Automatic EFT requests</h4>
      <p className="my-2 text-sm">Queue the available balance less {money(w.rules.withdrawalFee)} after 06:00 SAST when at least {money(w.rules.minWithdrawal)} can be sent to {w.bankAccount.bank} {w.bankAccount.masked}. Finance processes the transfer separately.</p>
      <select aria-label="EFT schedule" className={input} value={w.frequency} disabled={!!busy} onChange={e=>{
        const frequency=e.target.value;
        void act('schedule',()=>api('/wallet/schedule',{method:'PUT',body:{frequency}}),'EFT schedule saved.');
      }}><option value="manual">Manual only</option><option value="daily">Every day</option><option value="weekly">Every Monday</option></select>
    </section>}

    <section className="grid gap-6 rounded-2xl border border-[#e3e8ef] p-5 lg:grid-cols-[minmax(0,380px)_1fr]">
      <div>{w.card ? <CardFace card={w.card} programme={user?.name || w.cardProgramme.name} /> : <div className="flex aspect-[1.586] w-full max-w-sm flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-[#cbd3de] p-6 text-center text-sm text-[#5b6b82]"><Icon name="wallet" size={32} />No DROP card yet</div>}</div>
      <div className="grid content-start gap-4">
        <h4 className="font-display text-xl font-extrabold">Driver Cards</h4>
        {w.cardProgramme.sandbox && <p className="rounded-lg bg-orange/10 p-3 text-sm"><b>Sandbox</b> · Simulated issuance, dispatch and card transactions. No real purchases.</p>}
        {!w.card ? !w.cardProgramme.products.length ? <p>New cards are unavailable pending issuer approval.</p> :
          <form className="grid gap-3" onSubmit={e=>{
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const product = w.cardProgramme.products.find(p=>p.code===data.get('product'))!;
            void act('issue',()=>api('/wallet/card',{body:{product:product.code,terms:product.version,consent:true}}),'Sandbox card issued.');
          }}>
            <p className="text-sm">{verified ? 'Identity and address verified' : 'Complete identity and address checks in Verification.'}</p>
            <select className={input} name="product" aria-label="Sandbox product">{w.cardProgramme.products.map(p=><option key={p.code} value={p.code}>{p.network} · {p.type} {p.funding}</option>)}</select>
            <p className="text-sm">{w.cardProgramme.products[0].terms}</p>
            <label className="text-sm"><input type="checkbox" required /> I confirm my verified details and accept the sandbox terms.</label>
            <button className={limeButton} disabled={!verified || !!busy}>Apply for a sandbox card</button>
          </form> : <div className="flex flex-wrap gap-3">
            <p className="w-full text-sm">{w.card.stages?.join(' → ')}</p>
            {w.card.status === 'inactive' && <button className={button} disabled={!!busy} onClick={()=>act('activate',()=>api('/wallet/card/activate',{body:{}}),'Sandbox card activated.')}>Activate card</button>}
            {w.card.sandbox && ['active','frozen'].includes(w.card.status) && <form key={w.card.id} className="grid w-full gap-2 text-sm" onSubmit={e=>{
              e.preventDefault();
              const f=new FormData(e.currentTarget);
              const body={limit:Number(f.get('limit')),atm:f.has('atm'),online:f.has('online'),international:f.has('international')};
              void act('controls',()=>api('/wallet/card/controls',{body}),'Controls saved.');
            }}>
              <label>Purchase limit (ZAR)<input className={input} name="limit" type="number" min="0.01" step="0.01" max={w.cardProgramme.limits.perTransaction} required defaultValue={w.card.controls ? w.card.controls.limit/100 : w.cardProgramme.limits.perTransaction}/></label>
              {(['online','international','atm'] as const).map(k=><label key={k}><input type="checkbox" name={k} disabled={k==='atm'&&!w.cardProgramme.limits.atm} defaultChecked={(k!=='atm'||w.cardProgramme.limits.atm)&&(w.card?.controls?.[k]??true)}/> Allow {k==='atm'?'ATM withdrawals':k+' transactions'}</label>)}
              <button className={outline} disabled={!!busy}>Save controls</button>
            </form>}
            {w.card.status === 'active' && <button className={outline} disabled={!!busy} onClick={() => act('freeze', () => api('/wallet/card/freeze', { body: {} }), 'Card frozen. No payments will go through.')}>Freeze card</button>}
            {w.card.status === 'frozen' && <button className={button} disabled={!!busy} onClick={() => act('unfreeze', () => api('/wallet/card/unfreeze', { body: {} }), 'Card unfrozen.')}>Unfreeze card</button>}
            <select className={`${input} w-auto`} defaultValue="" aria-label="Report card" onChange={(e) => { const reason = e.target.value; e.target.value = ''; if (reason && window.confirm(`Stop this card permanently as ${reason}? This cannot be undone. You can order a replacement straight away.`)) void act('report', () => api('/wallet/card/report', { body: { reason } }), 'Card stopped. You can order a replacement now.'); }}><option value="" disabled>Report lost / stolen…</option><option value="lost">Lost</option><option value="stolen">Stolen</option><option value="fraud">Payment I don’t recognise</option></select>
          </div>}
        {w.declined.length > 0 && <div><p className="mb-2 text-sm font-semibold">Recent declined payments</p><ul className="grid gap-1 text-[13px]">{w.declined.slice(0, 4).map((d) => <li key={d.id} className="flex justify-between gap-3 rounded-lg bg-[#fff7f7] px-3 py-2"><span>{d.merchant} · {d.reason}</span><span>{money(d.amount)}</span></li>)}</ul></div>}
      </div>
    </section>

    <section className="rounded-2xl border border-[#e3e8ef] p-5">
      <div className="mb-3 flex items-center justify-between"><h4 className="font-display text-lg font-extrabold">Bank account</h4>{w.bankAccount && !editBank && <button className="text-sm font-semibold underline" onClick={() => setEditBank(true)}>Change</button>}</div>
      {w.bankAccount && !editBank ? <p className="text-sm">{w.bankAccount.holder} · {w.bankAccount.bank} {w.bankAccount.accountType} {w.bankAccount.masked} · branch {w.bankAccount.branchCode}{w.bankAccount.holdUntil && Date.parse(w.bankAccount.holdUntil) > Date.now() && <span className="mt-1 block text-[12px] text-[#8a3a00]">New account: withdrawals open {new Date(w.bankAccount.holdUntil).toLocaleString('en-ZA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}.</span>}</p> :
        <form className="grid gap-4 md:grid-cols-2" onSubmit={(e) => { e.preventDefault(); const f = Object.fromEntries(new FormData(e.currentTarget)); void act('bank', () => api('/wallet/bank-account', { method: 'PUT', body: f }).then(() => setEditBank(false)), 'Bank account saved.'); }}>
          <Field label="Account holder" hint="Must be you, as on your ID"><input name="holder" required className={input} autoComplete="name" /></Field>
          <Field label="Bank"><select name="bank" required className={input} defaultValue="">{[<option key="" value="" disabled>Choose…</option>, ...w.banks.map((b) => <option key={b}>{b}</option>)]}</select></Field>
          <Field label="Account number"><input name="accountNumber" required inputMode="numeric" className={input} autoComplete="off" /></Field>
          <Field label="Branch code" hint="Universal branch code, 6 digits"><input name="branchCode" required inputMode="numeric" maxLength={6} className={input} /></Field>
          <Field label="Account type"><select name="accountType" className={input}><option>Cheque</option><option>Savings</option><option>Transmission</option></select></Field>
          {!user?.demo && <Field label="Your DROP password" hint="Confirms it’s really you"><input name="currentPassword" type="password" required autoComplete="current-password" className={input} /></Field>}
          <div className="flex items-end gap-3"><button className={button} disabled={!!busy}>Save bank account</button>{editBank && <button type="button" className="text-sm underline" onClick={() => setEditBank(false)}>Cancel</button>}</div>
          <p className="text-[12px] text-[#5b6b82] md:col-span-2">Your account number is encrypted. You’ll get a notification whenever it changes, and for your security withdrawals to a changed account start after 24 hours.</p>
        </form>}
    </section>

    <section className="rounded-2xl border border-[#e3e8ef] p-5">
      <h4 className="mb-3 font-display text-lg font-extrabold">Wallet activity</h4>
      <Statements wallet={w} />
      {w.withdrawals.length > 0 && <><h4 className="mb-2 mt-6 text-sm font-semibold">Withdrawals</h4><ul className="grid gap-2 text-sm">{w.withdrawals.map((x) => <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-grey px-3 py-2"><span>{x.ref} · {money(x.amount)} to {x.bank} {x.masked}{x.bankReference && ` · ref ${x.bankReference}`}{x.reason && ` · ${x.reason}`}</span><StatusPill status={x.status === 'requested' ? 'processing' : x.status} /></li>)}</ul></>}
    </section>
  </div>;
}
