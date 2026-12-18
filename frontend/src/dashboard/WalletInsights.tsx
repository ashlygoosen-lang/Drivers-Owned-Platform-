import { useEffect, useState } from 'react';
import { api, money, date, type Wallet } from '../lib/api';
import { input, outline, ErrorText } from '../components/ui';

export function Earnings({ wallet }: { wallet: Wallet }) {
  const e = wallet.earnings;
  const peak = Math.max(1,...e.days.map(d => d.amount));
  const tiles: [string,number][] = [['Today',e.today],['This week',e.week],['This month',e.month],['Lifetime',e.lifetime],
    ['In progress',e.pending],['Awaiting settlement',e.awaiting],['Paid out',e.withdrawals],['Card spending',e.spending]];
  return <section className="grid gap-5 rounded-2xl border border-[#e3e8ef] p-5">
    <div className="flex flex-wrap items-center justify-between gap-2"><h3 className="font-display text-xl font-bold">Net earnings</h3>
      <span className="text-xs text-slate-600">ZAR · Johannesburg time · Includes cash kept</span></div>
    <div className="grid min-[360px]:grid-cols-2 gap-3 sm:grid-cols-4">{tiles.map(([label,value]) =>
      <div key={label} className="rounded-xl bg-grey p-3"><p className="text-xs text-slate-600">{label}</p>
        <b className="mt-1 block break-words text-base tabular-nums sm:text-lg">{money(value)}</b></div>)}</div>
    <div className="grid grid-cols-7 gap-1 text-center text-xs" aria-label="Last seven days">
      {e.days.map((d,i) => <div key={d.date} className="min-w-0" title={money(d.amount)}>
        <div className="flex h-24 items-end justify-center border-b border-slate-200">
          <div className={`w-2/3 rounded-t-md motion-safe:transition-all ` + (i===6 ? 'bg-orange' : 'bg-navy')}
            style={{height: Math.max(2,100*d.amount/peak)+'%'}} /></div>
        <p className="mt-2">{new Date(d.date+'T12:00:00Z').toLocaleDateString('en-ZA',{weekday:'narrow',timeZone:'Africa/Johannesburg'})}</p>
        <span className="break-words text-[10px] text-slate-600">{money(d.amount)}</span>
      </div>)}
    </div>
    <p className="text-sm">Reserved for EFT <b>{money(wallet.pendingWithdrawals)}</b> · Latest payout {wallet.withdrawals[0]?.status || '—'} · Card {wallet.card?.status || 'unlinked'}</p>
  </section>;
}

type Row = { id:string; type:string; memo:string; createdAt:string; amount:number; net:number|null };
function exportCsv(rows: Row[], month: string) {
  const escape = (s: string) => '"' + (/^\s*[=+@-]/.test(s) ? "'" : '') + s.replaceAll('"','""') + '"';
  const lines = rows.map(t => [escape(t.id),escape(t.createdAt),escape(t.type),escape(t.memo),t.amount.toFixed(2),t.net?.toFixed(2)].join(','));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([['Entry,UTC,Type,Description,Wallet ZAR,Trip net ZAR',...lines].join('\r\n')],{type:'text/csv'}));
  a.download = 'DROP-'+month+'.csv'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href),2000);
}

export function Statements({ wallet }: { wallet: Wallet }) {
  const [month,setMonth] = useState(wallet.earnings.days[6].date.slice(0,7));
  const [query,setQuery] = useState('');
  const [filter,setFilter] = useState('');
  const [error,setError] = useState('');
  const [rows,setRows] = useState<Row[]>([]);
  const latest = wallet.transactions[0]?.id;
  useEffect(() => {
    let current = true;
    setRows([]); setError('');
    if (month) api<{transactions:Row[]}>('/wallet/statement?month='+encodeURIComponent(month))
      .then(r => { if (current) setRows(r.transactions); })
      .catch(e => { if (current) setError(e.message); });
    return () => { current = false; };
  }, [month,latest]);
  const shown = rows.filter(t => t.type.startsWith(filter) && [t.id,t.type,t.memo].join(' ').toLowerCase().includes(query.toLowerCase()));
  return <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
    <div className="grid grid-cols-[minmax(0,1fr)] gap-2 sm:grid-cols-2 lg:grid-cols-4">
      <input className={input+" min-w-0 max-w-full"} aria-label="Month" type="month" value={month} onChange={e=>setMonth(e.target.value)}/>
      <input className={input} aria-label="Search transactions" placeholder="Search transactions" value={query} onChange={e=>setQuery(e.target.value)}/>
      <select className={input} aria-label="Activity type" value={filter} onChange={e=>setFilter(e.target.value)}>
        <option value="">All activity</option><option value="trip.">Trip earnings</option><option value="withdrawal.">Withdrawals</option>
        <option value="card.">Card activity</option><option value="card.reversal">Reversals</option><option value="card.adjustment">Adjustments</option>
      </select>
      <button className={outline} disabled={!shown.length} onClick={()=>exportCsv(shown,month)}>Download CSV</button>
    </div>
    <ErrorText>{error}</ErrorText>
    <p className="text-sm text-slate-600">{shown.length} entries · Wallet change {money(shown.reduce((n,t)=>n+Math.round(t.amount*100),0)/100)}</p>
    {shown.map(t=><details key={t.id} className="border-b border-slate-100 pb-3 text-sm">
      <summary className="cursor-pointer"><b className="float-right ml-2">{money(t.amount)}</b>{t.memo}</summary>
      <button className="mt-2 underline" onClick={async()=>{
        const reason=window.prompt('Describe the issue in at least eight characters. Leave out sensitive account information.');
        if (!reason) return;
        try { await api('/wallet/disputes',{body:{entryId:t.id,reason}}); window.alert('Sent to finance for review.'); }
        catch(e){setError((e as Error).message);}
      }}>Report a problem</button>
      <p className="mt-2 break-words text-xs text-slate-600">{date(t.createdAt)} · {t.type} · {t.id}{t.net != null && ' · Trip net '+money(t.net)}</p>
    </details>)}
  </div>;
}
