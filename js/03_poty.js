/* ============================================================
   03_poty.js
   Player-of-the-Year: localStorage read/write, seed-year init,
   points calculation from a completed tournament's payouts.
   Note: pushTournamentToCloud is NOT here — it's defined inside
   the POTYView component (uses local state/hooks) and moves with
   POTYView when we get to 09_potyview.js, per the migration rule.
   ============================================================ */

function potyKey(yr){return 'spc_poty_'+yr;}
function loadPOTYForYear(yr){try{const d=JSON.parse(localStorage.getItem(potyKey(yr)));if(d&&d.players)return d;return null;}catch(e){return null;}}
function initPOTY(yr){const existing=loadPOTYForYear(yr);if(existing)return existing;const players={};if(yr===2026){Object.entries(POTY_INITIAL_2026).forEach(([name,pts])=>{players[name]={points:pts,events:['SPC XX & XXI (pre-loaded)']};});}const d={year:yr,players,committed:[],aliases:{}};localStorage.setItem(potyKey(yr),JSON.stringify(d));return d;}
function savePOTY(d){try{localStorage.setItem(potyKey(d.year),JSON.stringify(d));}catch(e){}}
function getPotyYears(){const years=[];for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k&&k.startsWith('spc_poty_')){const y=parseInt(k.replace('spc_poty_',''));if(!isNaN(y))years.push(y);}}const cur=new Date().getFullYear();if(years.indexOf(cur)<0)years.push(cur);return years.sort((a,b)=>b-a);}
function getPotyPoints(tournament){
  if(tournament&&tournament.eventType==='satellite') return [];
  const results=[];
  const payoutMap={};
  effectivePayoutTable(tournament).forEach((p,i)=>{payoutMap[p.position||i+1]=p;});
  const places=finishingPlaces(tournament);
  const finished=tournament.players.filter(p=>places[p.id]!=null).sort((a,b)=>places[a.id]-places[b.id]);
  const resolved=resolvePlacePayouts(tournament);
  const add=(name,eff)=>results.push({name,payoutAmount:eff,extraBagAmount:0,totalPrize:eff,points:Math.floor(eff/POTY_RATE)});
  finished.forEach(p=>{
    const split=(resolved[p.id]&&resolved[p.id].split)?resolved[p.id]:null;
    if(split){ const eff=(tournament.dealMade&&split.dealAmount!=null)?split.dealAmount:split.amount; if(eff>0) add(p.name,eff); return; }
    const po=payoutMap[places[p.id]];
    if(po&&po.amount>0) add(p.name,(tournament.dealMade&&po.dealAmount!=null)?po.dealAmount:po.amount);
  });
  (tournament.extraBagWinners||[]).forEach(w=>{
    const amt=w.bags*1500;
    const existing=results.find(r=>r.name===w.name);
    if(existing){existing.extraBagAmount=amt;existing.totalPrize+=amt;existing.points=Math.floor(existing.totalPrize/POTY_RATE);}
    else results.push({name:w.name,payoutAmount:0,extraBagAmount:amt,totalPrize:amt,points:Math.floor(amt/POTY_RATE)});
  });
  return results.filter(r=>r.points>0);
}
/* The cloud commit log, newest first, whatever order the server sends it in. */
function potyUndoHistory(commits){
  return (commits||[]).map(c=>({tournamentId:c.tournament_id,tournamentName:c.tournament_name,date:c.committed_at,pointsAdded:c.points_added,commitId:c.id}))
    .sort((a,b)=>(Date.parse(b.date)||0)-(Date.parse(a.date)||0));
}
function potyUndoMessage(c){
  const pts=Array.isArray(c.pointsAdded)?c.pointsAdded:[];
  const total=pts.reduce((s,p)=>s+(Number(p.points)||0),0);
  const d=new Date(c.date);
  const when=d.toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'})+', '+d.toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',hour12:false});
  return 'Undo the most recent POTY commit: '+(c.tournamentName||c.tournamentId)+', committed '+when+' ('+pts.length+' player'+(pts.length===1?'':'s')+', '+total.toLocaleString('en-US')+' points)? This subtracts those points from the standings.';
}
