import { useState } from 'react';
import { api, date, money } from '../lib/api';
import { useStepUp } from '../lib/stepUp';
import { outline, ErrorText } from '../components/ui';
import { useLoad } from './common';

type Review = {
  cases: { id:string; kind:string; ref:string; status:string; fee:number; reason?:string; proposal?:string; amount?:number; currency?:string }[];
  trail: { id:string; actorName:string; action:string; at:string; reason?:string }[];
  paused:boolean; lastReceipt?:string; lastCardEvent?:string;
};

export function FinanceReview({ refresh }: { refresh:()=>void }) {
  const {data,reload} = useLoad<Review>('/finance/review');
  const [error,setError] = useState('');
  const step = useStepUp();
  if (!data) return null;
  async function decide(path:string, body:object) {
    const reason = window.prompt('Document your decision in at least eight characters. Exclude card and bank details.');
    if (!reason) return;
    try {
      setError('');
      await step.guard(async()=>{
        await api('/finance/'+path,{body:{...body,reason}});
        void reload(); refresh();
      });
    } catch(e) { setError((e as Error).message); }
  }
  return <section className="grid gap-3 rounded-2xl border border-slate-200 p-5 text-sm">
    {step.dialog}
    <h4 className="font-display text-lg font-bold">Financial review · {data.cases.length} open</h4>
    <p>Last receipt {data.lastReceipt ? date(data.lastReceipt):'—'} · Last processor event {data.lastCardEvent ? date(data.lastCardEvent):'—'}</p>
    <button className={outline+' w-fit'} onClick={()=>decide('schedule',{paused:!data.paused})}>{data.paused?'Resume':'Pause'} automatic EFT requests</button>
    <ErrorText>{error}</ErrorText>
    {data.cases.map(c=><div className="grid gap-2 rounded-lg bg-grey p-3" key={c.id}>
      <b className="break-all">{c.kind} · {c.ref} · {c.status}</b>
      <p>{c.reason || (c.currency+' '+((c.amount || 0)/100).toFixed(2))} {c.proposal}</p>
      <div className="flex flex-wrap gap-2">
        {c.fee>0 && <button className={outline} onClick={()=>decide('review/'+c.id,{action:c.status==='open'?'propose':'approve'})}>
          {c.status==='open'?'Propose':'Approve'} fee return · {money(c.fee/100)}</button>}
        <button className={outline} onClick={()=>decide('review/'+c.id,{action:'close'})}>Close without credit</button>
      </div>
    </div>)}
    <details><summary className="cursor-pointer font-semibold">Recent finance audit records</summary>
      {data.trail.map(t=><p className="mt-2" key={t.id}>{date(t.at)} · {t.actorName} · {t.action} {t.reason}</p>)}
    </details>
  </section>;
}
