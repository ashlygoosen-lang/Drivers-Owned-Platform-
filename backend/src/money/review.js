import { createHash } from 'node:crypto';
import { db, id, now, settings, setSettings } from '../db.js';
import { audit, notify } from '../kyc.js';
import { journal, rands, walletAccount } from './ledger.js';
import { wrap, bad, str, oneOf, HttpError } from '../validate.js';

function reason(req) {
  const value = str(req.body?.reason, 'Reason', { min: 8, max: 240 });
  if (/(?:\d[ -]?){12,}/.test(value)) throw bad('Remove sensitive numbers from this note.');
  return value;
}

export async function unmatched(tx) {
  const key = 'charge-' + createHash('sha256').update(tx.reference).digest('hex');
  if (db.byId('financeCases', key)) return;
  // No raw provider payloads, payment credentials or customer profile fields.
  await db.insertStrict('financeCases', { id:key, kind:'Unmatched Paystack charge', status:'open',
    ref: tx.reference.slice(0,100), amount: Number(tx.amount) || 0, currency: String(tx.currency || '').slice(0,3), createdAt:now() });
}

export function reviewRoutes(router, driver, finance, sensitive) {
  router.post('/wallet/disputes', driver, wrap(async (req,res) => {
    const entryId = str(req.body?.entryId,'Transaction',{min:1,max:64});
    const item = db.usingPostgres() ? (await db.sql("select data from drop_docs where collection='ledger' and id=$1 and not deleted",[entryId]))[0]?.data : db.byId('ledger',entryId);
    if (!item?.lines.some(l => l.account === walletAccount(req.user.id))) throw new HttpError(404,'Transaction unavailable.');
    const fee = item.type.startsWith('trip.') ? item.lines.find(l=>l.account==='fees')?.cr || 0 : 0;
    const record = { id: 'entry-'+entryId, entryId, kind: 'Wallet dispute', userId:req.user.id, ref: item.meta?.bookingRef || item.id,
      status:'open', reason:reason(req), fee, createdAt:now() };
    await db.insertStrict('financeCases', record, {conflict: x=>x.id===record.id, message:'Already submitted.'});
    audit(req.user,'finance.disputed',record.id);
    res.status(201).json({id:record.id});
  }));

  router.get('/finance/review',finance,(_req,res)=>{
    const events = db.all('cardEvents');
    res.json({ paused:Boolean(settings().scheduledEftPaused), lastCardEvent:events.at(-1)?.createdAt,
      lastReceipt:db.all('payments').at(-1)?.createdAt,
      cases:db.all('financeCases').filter(c=>c.status!=='closed').slice().reverse(),
      trail:db.all('audit').filter(x=>x.action.startsWith('finance.')).slice(-25).reverse()
        .map(({id,action,at,actorName,detail})=>({id,action,at,actorName,reason:detail.reason})) });
  });

  router.post('/finance/schedule',finance,sensitive,wrap(async(req,res)=>{
    const note=reason(req);
    if (typeof req.body.paused !== 'boolean') throw bad('Choose a schedule state.');
    setSettings({scheduledEftPaused:req.body.paused});
    audit(req.user,'finance.schedule', 'platform',{paused:req.body.paused,reason:note});
    await db.flush();
    res.json({ok:true});
  }));

  router.post('/finance/review/:id',finance,sensitive,wrap(async(req,res)=>{
    const c=await db.byIdFresh('financeCases',req.params.id);
    if (!c || c.status==='closed') throw bad('Case unavailable.');
    const action=oneOf(req.body?.action,['close','propose','approve'],'Decision');
    const note=reason(req);
    const inserts=[];
    const patch={ status:'closed', closedBy:req.user.id, resolution:note, closedAt:now() };
    if (action!=='close') {
      if (!c.fee || !c.userId || c.kind!=='Wallet dispute') throw bad('Only a posted trip fee can be returned.');
      if (action==='propose') {
        if (c.status!=='open') throw bad('Already proposed.');
        const saved=await db.updateStrict('financeCases',c.id,{status:'proposed',proposedBy:req.user.id,proposal:note},{when:{status:'open'}});
        if (!saved) throw bad('Case has changed.');
        audit(req.user,'finance.propose',c.id,{reason:note});
        return res.json({ok:true});
      }
      if (c.status!=='proposed' || c.proposedBy===req.user.id || req.user.role!=='admin')
        throw new HttpError(403,'A different administrator must approve this credit.');
      inserts.push({bucket:'ledger',doc:journal({type:'fee.returned',key:'fee-return:'+c.entryId,
        memo:'Service fee returned · '+c.ref, actor:req.user.id,
        lines:[{account:'fees',dr:c.fee},{account:walletAccount(c.userId),cr:c.fee}],
        meta:{caseId:c.id,userId:c.userId,proposer:c.proposedBy,proposal:c.proposal,reason:note}})});
    }
    const changed=await db.updateStrict('financeCases',c.id,patch,{when:{status:c.status},inserts});
    if (!changed) throw bad('Case has changed.');
    audit(req.user,'finance.'+action,c.id,{reason:note});
    if (c.userId) notify(c.userId,'Wallet review complete',action==='approve'?'R'+rands(c.fee).toFixed(2)+' service fee returned.':'Review closed. Contact support for details.','wallet');
    res.json({ok:true});
  }));
}
