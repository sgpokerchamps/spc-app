/* ============================================================
   07_views.js
   Floor-facing subviews shown inside the Sidebar navigation:
   Register, Blind Edit, Clock, Players (+ RegistrationBoard
   helper), Tables, Activity Log. POTYView and PayoutsView are
   NOT here — they're substantial enough to get their own files
   (09_potyview.js, 08_payouts.js) per the plan.
   ============================================================ */

/* QR code drawn locally (js/00_qrcode.js, no internet). Shows nothing if the library is not there. */
function QrCode({text,size}) {
  const mod=React.useMemo(()=>{ try{ if(typeof qrcode!=='function'||!text) return null; const q=qrcode(0,'M'); q.addData(text); q.make(); return q; }catch(e){ return null; } },[text]);
  if(!mod) return null;
  const n=mod.getModuleCount(); let d='';
  for(let r=0;r<n;r++) for(let c=0;c<n;c++) if(mod.isDark(r,c)) d+='M'+c+' '+r+'h1v1h-1z';
  const s=size||104;
  return <svg viewBox={'0 0 '+(n+8)+' '+(n+8)} width={s} height={s} shapeRendering="crispEdges" style={{background:'#fff',borderRadius:6,flex:'none'}} aria-label={'QR code for '+text}><g transform="translate(4 4)"><path d={d} fill="#000"/></g></svg>;
}

/* ==== REGISTER VIEW ==== */
function RegisterView({tournament, onRegister, onSetMode, onAssignSeat, onSeatAll, serverInfo, onRegAction}) {
  const inputRef = useRef(null);
  const [lastScanned, setLastScanned] = useState('');
  const [suggestions, setSuggestions] = useState([]);
  const [selIdx, setSelIdx] = useState(-1);
  const [syncStatus, setSyncStatus] = useState(() => {
    try {
      const ts = localStorage.getItem('spc_members_synced_at');
      const cache = JSON.parse(localStorage.getItem('spc_members_cache')||'{}');
      const count = Object.keys(cache).length;
      return ts ? `${count} members · synced ${new Date(ts).toLocaleString()}` : 'Not synced';
    } catch(e) { return 'Not synced'; }
  });

  async function syncMembers() {
    setSyncStatus('Syncing...');
    try {
      const res = await fetch('https://spc-members.onrender.com/api/members');
      const data = await res.json();
      if(data.members) {
        const cache = {};
        data.members.forEach((m, i) => {
          const key = m.member_id || ('noId_'+i);
          cache[key] = {name: m.name, country: m.country || null, memberId: m.member_id || null};
        });
        localStorage.setItem('spc_members_cache', JSON.stringify(cache));
        localStorage.setItem('spc_members_synced_at', data.syncedAt);
        if(window._spcSendMembers) window._spcSendMembers();
        setSyncStatus(`${data.members.length} members · synced ${new Date(data.syncedAt).toLocaleString()}`);
      }
    } catch(e) {
      setSyncStatus('Sync failed — check internet connection');
    }
  }
  const displayLog = (tournament.regLog||[]).filter(r=>Date.now()-r.ts<600000);
  function addToLog(entry){
    // Append to the live event's log (never overwrite: the counter and undo also write to it)
    if(window._spcAddRegLog) window._spcAddRegLog(entry);
  }

  const evCfg = EVENT_CONFIGS[tournament.eventType]||null;
  const mode = tournament.seatingMode||'auto';
  const [assigningId,setAssigningId]=useState(null);
  const [assignTable,setAssignTable]=useState('');
  const [assignSeatN,setAssignSeatN]=useState('');
  const [assignChoose,setAssignChoose]=useState(false);
  const spt=tournament.seatsPerTable||9;
  const allTables=getTableNumbers(tournament);
  function getEmptySeats(tNum){
    if(!tNum)return[];
    const occupied=new Set(tournament.players.filter(p=>p.status==='active'&&p.tableNum===Number(tNum)).map(p=>p.seatNum));
    const seats=[];
    for(let s=1;s<=spt;s++){const lk=(tournament.seatLocks||{})[tNum+'-'+s];if(!occupied.has(s)&&lk!=='reg'&&lk!=='move'&&lk!=='all')seats.push(s);}
    return seats;
  }
  function confirmAssign(){
    if(!(assigningId&&assignTable&&assignSeatN))return;
    const problem=seatProblem(tournament,assignTable,assignSeatN,{[assigningId]:true});
    if(problem){alert(seatRefusalText(problem,assignTable,assignSeatN));return;}
    onAssignSeat(assigningId,Number(assignTable),Number(assignSeatN));setAssigningId(null);setAssignTable('');setAssignSeatN('');
  }
  function autoAssign(p){
    if(!findSeat(tournament.players,allTables,spt,tournament.seatLocks||{}).tableNum){alert('No free seat for '+p.name+'. Open a table or free a seat.');return;}
    onAssignSeat(p.id);setAssigningId(null);
  }
  const cur = tournament.structure[tournament.currentLevelIdx];
  const curLevel = cur&&!cur.isBreak ? cur.level : null;

  // Re-entry open/closed
  const reentryUntil = evCfg ? reentryUntilOf(tournament) : 0;
  const maxR = evCfg ? evCfg.maxReentries : 0;
  const reentryOpen = reentryUntil > 0 && (curLevel === null || curLevel <= reentryUntil);
  const reentryDesc = !evCfg ? '' :
    maxR === 0 ? 'No re-entries' :
    maxR === 1 ? `1 re-entry · closes after Level ${reentryUntil}` :
    `Unlimited re-entries · closes after Level ${reentryUntil}`;

  // Unassigned players (manual mode)
  const unassigned = awaitingPlayers(tournament);

  // Stats
  const active = tournament.players.filter(p=>p.status==='active').length;
  const totalEntries = tournament.players.length + (tournament.inheritedEntries||0);
  const tablesUsed = [...new Set(tournament.players.filter(p=>p.status==='active'&&openSeatOf(tournament,p)).map(p=>p.tableNum))].length;

  // Focus scan field on mount and whenever user clicks anywhere in the panel
  useEffect(()=>{ if(inputRef.current) inputRef.current.focus(); },[]);

  function handleScan(raw) {
    setLastScanned('');
    setSuggestions([]);
    setSelIdx(-1);
    const result = parseQR(raw);
    if(!result) return;
    const name = result.name;
    const country = result.country || null;

    // Check for duplicate (same name, currently active)
    const isDup = !!tournament.players.find(p=>p.name===name&&p.status==='active');
    // Check re-entry (same name was busted before)
    const wasActive = !!tournament.players.find(p=>p.name===name&&p.status==='busted');
    const isReentry = wasActive && !isDup;

    // Shared rule (same function the server uses): re-entry limit, Day 2 no-entries
    const chk = checkRegistration(buildTournamentPayload(tournament), name);
    if(chk.blocked) { alert(chk.blocked.message); return; }
    // The counter stops at a manual Close; the desk can still override, with a confirm and a log entry
    const rw0 = regWindow(tournament.reg, lateRegEndsAtOf(tournament), Date.now());
    if(!rw0.accepting) {
      const nm0 = evCfg ? evCfg.short : tournament.name;
      if(!confirm(nm0+' registration is closed. Register anyway?')) return;
      if(onRegAction) onRegAction('override', name);
    }

    onRegister(name, false, country);
    SoundEngine.register();

    // Find the seat that was just assigned (last registered player)
    // We look it up after state update — store it for the log
    const logEntry = {name, country, isDup, isReentry, ts: Date.now(), tableNum: null, seatNum: null};
    addToLog(logEntry);
  }

  function handleKeyDown(e) {
    if(e.key==='ArrowDown') {
      e.preventDefault();
      setSelIdx(i => Math.min(i+1, suggestions.length-1));
    } else if(e.key==='ArrowUp') {
      e.preventDefault();
      setSelIdx(i => Math.max(i-1, -1));
    } else if(e.key==='Enter') {
      if(selIdx>=0 && suggestions[selIdx]) {
        const picked = suggestions[selIdx];
        setLastScanned('');
        setSuggestions([]);
        setSelIdx(-1);
        handleScan(picked);
      } else {
        const val = e.target.value.trim();
        if(val) { handleScan(val); e.target.value=''; }
      }
    } else if(e.key==='Escape') {
      setSuggestions([]);
      setSelIdx(-1);
    }
  }

  function handleChange(e) {
    const val = e.target.value;
    setLastScanned(val);
    const q = val.trim().toLowerCase();
    if(q.length < 2) { setSuggestions([]); setSelIdx(-1); return; }
    // Don't show suggestions for SPC Member IDs
    if(/^spc-/i.test(q)) { setSuggestions([]); setSelIdx(-1); return; }
    try {
      const cache = JSON.parse(localStorage.getItem('spc_members_cache')||'{}');
      const names = Object.values(cache).map(e => typeof e === 'string' ? e : e.name).filter(Boolean);
      const matches = names.filter(n => n.toLowerCase().includes(q)).slice(0, 6);
      setSuggestions(matches);
      setSelIdx(-1);
    } catch(e) { setSuggestions([]); }
  }

  return(
    <div className="reg-wrap" onClick={()=>inputRef.current&&inputRef.current.focus()}>
      <div className="reg-header">
        <div className="reg-title">Registration</div>
        <div className="reg-mode-row">
          <span className="reg-mode-label">Seating</span>
          <div className="mode-toggle">
            <button className={`mode-btn ${mode==='auto'?'active':''}`} onClick={e=>{e.stopPropagation();onSetMode('auto');}}>Auto</button>
            <button className={`mode-btn ${mode==='manual'?'active':''}`} onClick={e=>{e.stopPropagation();onSetMode('manual');}}>Manual</button>
          </div>
        </div>
      </div>

      {/* Staff connection URLs */}
      {serverInfo&&(
        <div style={{display:'flex',gap:10,marginBottom:16}}>
          <div style={{flex:1,background:'#0f0c04',border:'1px solid #2a1c06',borderRadius:8,padding:'10px 14px',display:'flex',gap:12,alignItems:'center'}}>
            <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:11,letterSpacing:1.5,textTransform:'uppercase',color:'#c8973a',marginBottom:5,fontWeight:700}}>Counter staff URL</div>
            <div style={{fontSize:15,color:'#e8d8a0',fontWeight:700,wordBreak:'break-all'}}>{`http://${serverInfo.ip}:${serverInfo.port}/register`}</div>
            {serverInfo.all&&serverInfo.all.length>1&&<div style={{marginTop:6,fontSize:11,color:'#7a6a3a'}}>Other networks on this laptop: {serverInfo.all.filter(a=>a.ip!==serverInfo.ip).map(a=>(<span key={a.ip} style={{marginRight:10}}>{a.label}: {`http://${a.ip}:${serverInfo.port}/register`} <button type="button" style={{fontSize:10,cursor:'pointer'}} onClick={()=>window._spcChooseIp&&window._spcChooseIp(a.ip)}>Use this</button></span>))}</div>}
          </div>
            <QrCode text={`http://${serverInfo.ip}:${serverInfo.port}/register`}/>
          </div>
          <div style={{flex:1,background:'#060e09',border:'1px solid #1a2e22',borderRadius:8,padding:'10px 14px',display:'flex',gap:12,alignItems:'center'}}>
            <div style={{flex:1,minWidth:0}}>
            <div style={{fontSize:11,letterSpacing:1.5,textTransform:'uppercase',color:'#7aaa82',marginBottom:5,fontWeight:700}}>Floor staff URL</div>
            <div style={{fontSize:15,color:'#3dba6f',fontWeight:700,wordBreak:'break-all'}}>{`http://${serverInfo.ip}:${serverInfo.port}`}</div>
            {serverInfo.all&&serverInfo.all.length>0&&<div style={{marginTop:6,fontSize:11,color:'#3a7a52'}}>On: {(serverInfo.all.find(a=>a.ip===serverInfo.ip)||{}).label||'this network'}{serverInfo.all.length>1?' (this laptop is on '+serverInfo.all.length+' networks)':''}{serverInfo.all.length>1&&!serverInfo.prefSet&&<span style={{color:'#e07a5f',fontWeight:700,marginLeft:8}}>Pick the venue network: tap Use this on the counter URL box.</span>}</div>}
          </div>
            <QrCode text={`http://${serverInfo.ip}:${serverInfo.port}`}/>
          </div>
        </div>
      )}

      {tournament.reg&&(()=>{
        const reg=tournament.reg; const now0=Date.now(); const rw=regWindow(reg,lateRegEndsAtOf(tournament),now0);
        const noEnt=!!(evCfg&&evCfg.noEntries);
        const labels={notOpen:'NOT OPEN',open:'OPEN',lateGrace:'LATE REG GRACE',lateOver:'LATE REG OVER',closingGrace:'CLOSING',closed:'CLOSED'};
        const hm=ms=>new Date(ms).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',hour12:false});
        const lateText=noEnt?'Closed to entries and re-entries.':reg.lateRegLevel==null?'No late-registration level set.':('Late reg until end of Level '+reg.lateRegLevel+' (+'+reg.graceMins+' min)'+(rw.adviceEndsAt?(' - advisory window ends '+hm(rw.adviceEndsAt)):''));
        return(
          <div className="reg-panel" onClick={e=>e.stopPropagation()}>
            <div style={{display:'flex',alignItems:'center',gap:12,flexWrap:'wrap'}}>
              <span style={{fontSize:11,letterSpacing:2,color:'#5a9a6a',fontWeight:700}}>COUNTER REGISTRATION</span>
              <span className={'reg-state '+rw.state}>{labels[rw.state]}</span>
              <span style={{fontSize:12,color:'#7aaa82'}}>{lateText}</span>
            </div>
            <div style={{display:'flex',gap:8,marginTop:10,flexWrap:'wrap',alignItems:'center'}}>
              <button className="reg-btn" disabled={noEnt||reg.status==='open'} onClick={()=>onRegAction('open')}>Open</button>
              <button className="reg-btn" disabled={reg.status!=='open'} onClick={()=>onRegAction('close')}>Close (grace {reg.graceMins} min)</button>
              <button className="reg-btn danger" disabled={reg.status==='notOpen'||(reg.status==='closed'&&!rw.accepting)} onClick={()=>onRegAction('closeNow')}>Close immediately</button>
              <button className="reg-btn" disabled={noEnt||reg.lateRegLevel==null} onClick={()=>onRegAction('extend')}>Extend +1 level</button>
              {!noEnt&&<label style={{fontSize:12,color:'#7aaa82'}}>Late reg level <input key={'l'+reg.lateRegLevel} type="number" defaultValue={reg.lateRegLevel==null?'':reg.lateRegLevel} style={{width:56}} onBlur={e=>onRegAction('setLevel',e.target.value===''?null:+e.target.value)}/></label>}
              {!noEnt&&<label style={{fontSize:12,color:'#7aaa82'}}>Grace (min) <input key={'g'+reg.graceMins} type="number" defaultValue={reg.graceMins} style={{width:56}} onBlur={e=>onRegAction('setGrace',+e.target.value)}/></label>}
            </div>
          </div>
        );
      })()}

      {/* Member sync */}
      <div style={{display:'flex',alignItems:'center',gap:10,marginBottom:16,background:'#0a0812',border:'1px solid #2a1c3a',borderRadius:8,padding:'10px 14px'}}>
        <button onClick={e=>{e.stopPropagation();syncMembers();}} style={{padding:'8px 16px',background:'#C9A227',color:'#111',fontSize:13,fontWeight:700,border:'none',borderRadius:6,cursor:'pointer',whiteSpace:'nowrap'}}>Sync Members</button>
        <div style={{fontSize:12,color:'#a89060'}}>{syncStatus}</div>
      </div>

      {/* Stats row */}
      <div className="reg-info-row">
        <div className="reg-info-card">
          <div className="reg-info-lbl">Active players</div>
          <div className="reg-info-val">{active}</div>
        </div>
        <div className="reg-info-card">
          <div className="reg-info-lbl">Total entries</div>
          <div className="reg-info-val">{totalEntries}</div>
        </div>
        <div className="reg-info-card">
          <div className="reg-info-lbl">Tables</div>
          <div className="reg-info-val">{tablesUsed}</div>
        </div>
        {evCfg&&evCfg.reentryUntilLevel>0&&(
          <div className="reg-info-card">
            <div className="reg-info-lbl">Re-entries</div>
            <div className="reg-info-val" style={{fontSize:13}}>
              <span className={`reentry-badge ${reentryOpen?'open':'closed'}`}>
                {reentryOpen ? '⬤ OPEN' : '✕ CLOSED'}
              </span>
              <div style={{fontSize:12,color:'#7aaa82',marginTop:4}}>{reentryDesc}</div>
            </div>
          </div>
        )}
      </div>

      {/* Scan input */}
      <div className="scan-box">
        <div className="scan-label">Scan SPC card / boarding pass / type name + Enter</div>
        <input
          ref={inputRef}
          className="scan-input"
          placeholder="Ready to scan…"
          value={lastScanned}
          onChange={handleChange}
          onKeyDown={handleKeyDown}
          autoComplete="off"
          autoCorrect="off"
          autoCapitalize="off"
          spellCheck={false}
        />
        {suggestions.length>0 && (
          <div style={{position:'relative'}}>
            <div style={{position:'absolute',top:0,left:0,right:0,zIndex:50,background:'#1a2a1e',border:'1px solid #3a5a3e',borderRadius:8,maxHeight:240,overflowY:'auto'}}>
              {suggestions.map((s,i)=>(
                <div key={s}
                  onMouseDown={e=>{e.preventDefault();setLastScanned('');setSuggestions([]);setSelIdx(-1);handleScan(s);}}
                  style={{padding:'10px 14px',cursor:'pointer',fontSize:15,color:i===selIdx?'#111':'#e8f0ea',background:i===selIdx?'#c8973a':'transparent',borderBottom:'1px solid #2a3a2e'}}>
                  {s}
                </div>
              ))}
            </div>
          </div>
        )}
        <div className="scan-hint">
          {mode==='auto' ? 'Player will be auto-seated at the least-full table' : 'Player will be added to the unassigned queue — assign seats from Tables tab'}
        </div>
      </div>

      {/* Unassigned queue (manual mode) */}
      {unassigned.length>0&&(
        <div className="unassigned-queue">
          <div className="uq-hdr">
            <span className="uq-title">⚠ Awaiting seat assignment — {unassigned.length} player{unassigned.length!==1?'s':''}</span>
          </div>
          <SeatAllBar tournament={tournament} count={unassigned.length} onSeatAll={onSeatAll}/>
          {unassigned.map(p=>(
            <div key={p.id} style={{padding:'8px 14px',borderBottom:'1px solid #1a2e22'}}>
              <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8}}>
                <span className="uq-name">{p.name}{pf(p)}<span style={{marginLeft:8,fontSize:11,color:'#8a7a4a',fontWeight:400}}>{awaitingNote(p,Date.now())}</span></span>
                {assigningId===p.id?(
                  <button style={{fontSize:11,background:'none',border:'1px solid #3a2020',borderRadius:4,color:'#8a4040',cursor:'pointer',padding:'3px 8px'}} onClick={()=>setAssigningId(null)}>Cancel</button>
                ):(
                  <button className="uq-btn" onClick={()=>{setAssigningId(p.id);setAssignChoose(false);setAssignTable('');setAssignSeatN('');}}>Assign seat</button>
                )}
              </div>
              {assigningId===p.id&&!assignChoose&&(
                <div style={{display:'flex',gap:6,marginTop:6}}><button className="uq-btn" onClick={()=>autoAssign(p)}>Auto seat</button><button className="uq-btn" onClick={()=>setAssignChoose(true)}>Choose seat</button></div>
              )}
              {assigningId===p.id&&assignChoose&&(
                <div style={{display:'flex',gap:6,alignItems:'center',marginTop:6}}>
                  <select style={{flex:1,padding:'6px 8px',background:'#060e09',border:'1px solid #1a2e22',borderRadius:4,color:'#b2d4ba',fontSize:12,outline:'none'}}
                    value={assignTable} onChange={e=>{setAssignTable(e.target.value);setAssignSeatN('');}}>
                    <option value="">— Table —</option>
                    {allTables.map(t=>{const occ=tournament.players.filter(pp=>pp.status==='active'&&pp.tableNum===t).length;return <option key={t} value={t}>Table {t} ({occ}/{spt})</option>;})}
                  </select>
                  <select style={{flex:1,padding:'6px 8px',background:'#060e09',border:'1px solid #1a2e22',borderRadius:4,color:'#b2d4ba',fontSize:12,outline:'none'}}
                    value={assignSeatN} onChange={e=>setAssignSeatN(e.target.value)} disabled={!assignTable}>
                    <option value="">— Seat —</option>
                    {getEmptySeats(assignTable).map(s=><option key={s} value={s}>Seat {s}</option>)}
                  </select>
                  <button style={{padding:'6px 12px',background:'#1a3a22',border:'1px solid #2a5a32',borderRadius:4,color:'#3dba6f',fontSize:12,fontWeight:600,cursor:'pointer',whiteSpace:'nowrap'}}
                    onClick={confirmAssign} disabled={!assignTable||!assignSeatN}>✓ Assign</button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Recent registrations log */}
      <div className="reg-log">
        <div className="reg-log-hdr">
          <span className="reg-log-title">Recent registrations</span>
          <span style={{fontSize:11,color:'#3a5a42'}}>{displayLog.length} this session</span>
        </div>
        <div className="reg-log-list">
          {displayLog.length===0&&(
            <div style={{padding:'20px 16px',textAlign:'center',color:'#2a4a35',fontSize:12}}>No registrations yet this session</div>
          )}
          {displayLog.map((r,i)=>{
            // Look up current seat from tournament state
            const live = tournament.players.find(p=>p.name===r.name&&p.status==='active');
            const seatStr = live&&live.tableNum ? `T${live.tableNum} S${live.seatNum}` : null;
            return(
              <div key={i} className={`reg-log-row ${r.isDup?'dup':''}`}>
                <span className="reg-log-num">{displayLog.length-i}</span>
                <span className="reg-log-name">{r.name}{r.country?' '+countryFlag(r.country):''}</span>
                {r.isDup&&<span className="reg-log-badge dup">DUP</span>}
                {r.isReentry&&!r.isDup&&<span className="reg-log-badge reentry">RE-ENTRY</span>}
                {seatStr
                  ? <span className="reg-log-seat">{seatStr}</span>
                  : <span className="reg-log-seat unassigned">Unassigned</span>
                }
                <span className="reg-log-time">{new Date(r.ts).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})}</span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
/* ==== INSERT / APPEND LEVEL PANEL (one form for "Add to end of structure" and the inline "+" between rows; the op itself is insertStructureRow) ==== */
function AddLevelPanel({structure,afterIdx,disabled,onInsert,title,verb,onCancel}) {
  const upto=structure.slice(0,afterIdx+1).filter(r=>!r.isBreak);
  const levels=upto.length?upto:structure.filter(r=>!r.isBreak).slice(0,1);
  const last=levels[levels.length-1];
  const prev=levels[levels.length-2];
  function suggest(){
    if(!last) return {sb:'',bb:'',ante:'',mins:'',note:''};
    const dS=prev?last.sb-prev.sb:0, dB=prev?last.bb-prev.bb:0;
    const ok=prev&&dS>0&&dB>0;
    return {sb:String(ok?last.sb+dS:last.sb),bb:String(ok?last.bb+dB:last.bb),ante:String(last.ante||0),mins:String(last.mins),note:''};
  }
  const [kind,setKind]=useState('level');
  const [f,setF]=useState(suggest);
  useEffect(()=>{setKind('level');setF(suggest());},[structure.length,afterIdx]);
  const set=(k,v)=>setF(x=>({...x,[k]:v}));
  function pick(k){
    setKind(k);
    if(k==='level') setF(suggest());
    else setF(x=>({...x,mins:'10',note:k==='colourup'?'Colour Up':''}));
  }
  const n=v=>Number(v);
  const valid=kind==='level'?(n(f.sb)>0&&n(f.bb)>0&&n(f.ante)>=0&&n(f.mins)>0):n(f.mins)>0;
  function add(){
    if(!valid||disabled) return;
    onInsert(afterIdx,kind==='level'?{sb:n(f.sb),bb:n(f.bb),ante:n(f.ante)||0,mins:n(f.mins)}:{isBreak:true,mins:n(f.mins),note:f.note});
  }
  const inp={width:84,padding:'4px 6px',background:'#060e09',border:'1px solid #1a2e22',borderRadius:4,color:'#b2d4ba',fontSize:12,outline:'none',textAlign:'right'};
  const lbl={fontSize:10,letterSpacing:1.5,textTransform:'uppercase',color:'#3a5a42',fontWeight:600,marginBottom:3};
  const kb=(k,t)=><button className="btn-sec" style={{fontSize:12,padding:'4px 10px',...(kind===k?{borderColor:'#3dba6f',color:'#3dba6f'}:{})}} onClick={()=>pick(k)}>{t}</button>;
  return(
    <div style={{borderTop:onCancel?'none':'1px solid #1a2e22',background:onCancel?'#08120b':'transparent',padding:'12px 24px',display:'flex',alignItems:'flex-end',gap:12,flexWrap:'wrap'}}>
      <div>
        <div style={lbl}>{title||'Add to end of structure'}</div>
        <div style={{display:'flex',gap:6}}>{kb('level','Level')}{kb('break','Break')}{kb('colourup','Colour up')}</div>
      </div>
      {kind==='level'&&<>
        <div><div style={lbl}>SB</div><input style={inp} type="number" value={f.sb} onChange={e=>set('sb',e.target.value)}/></div>
        <div><div style={lbl}>BB</div><input style={inp} type="number" value={f.bb} onChange={e=>set('bb',e.target.value)}/></div>
        <div><div style={lbl}>Ante</div><input style={inp} type="number" value={f.ante} onChange={e=>set('ante',e.target.value)}/></div>
      </>}
      {kind!=='level'&&<div><div style={lbl}>Note</div><input style={{...inp,width:140,textAlign:'left'}} type="text" value={f.note} placeholder="e.g. Dinner" onChange={e=>set('note',e.target.value)}/></div>}
      <div><div style={lbl}>Mins</div><input style={inp} type="number" value={f.mins} onChange={e=>set('mins',e.target.value)}/></div>
      <button className="btn-primary" disabled={!valid||disabled} style={{opacity:(!valid||disabled)?0.4:1}} onClick={add}>{verb||'+ Add'} {kind==='level'?'level':kind==='break'?'break':'colour up'}</button>
      {onCancel&&<button className="btn-sec" onClick={onCancel}>Cancel</button>}
      {disabled&&<span style={{fontSize:11,color:'#527a5c'}}>Tournament complete - cannot add levels</span>}
    </div>
  );
}
/* ==== BLIND EDIT VIEW ==== */
/* Rows before the current one are locked. From the current row on: edit values, edit a break's note, insert a level/break after
   any row ("+" divider), delete any row after the current one. All changes are the shared structure ops (02_utils.js). */
function BlindEditView({tournament, onSetChips, onOp}) {
  const structure = tournament.structure || [];
  const curIdx = tournament.currentLevelIdx || 0;
  const complete = tournament.status==='complete';
  const [openIns,setOpenIns] = useState(null);
  const [msg,setMsg] = useState(null);

  function inputStyle(highlight,locked) {
    return {width:72,padding:'4px 6px',background:highlight?'#0f0c04':'#060e09',border:'1px solid '+(highlight?'#2a1c06':'#0e1a12'),borderRadius:4,color:locked?'#3a5a42':highlight?'#e8d8a0':'#b2d4ba',fontSize:12,outline:'none',textAlign:'right',opacity:locked?0.6:1};
  }
  // Validate against the current state first (to show the reason / the late-reg note), then apply as a functional update.
  function run(kind, ...args) {
    const r=structureOp(kind,tournament,args);
    if(!r.ok){ setMsg({err:r.error}); return false; }
    onOp(kind,...args);
    setMsg(r.notes&&r.notes.length?{note:r.notes.join(' · ')}:null);
    return true;
  }
  function edit(i,field,val){
    const before=structure[i];
    if(run('edit',i,{[field]:val})&&i===curIdx&&field==='mins'&&before&&Number(val)!==before.mins) setMsg({note:'Level minutes changed - the clock was adjusted by the difference.'});
  }
  function del(i){
    const lv=structure[i], pv=i>0?structure[i-1]:null;
    if(!confirm('Delete '+(lv.isBreak?structureRowLabel(lv)+' after '+structureAfterLabel(pv):structureRowLabel(lv))+'?')) return;
    run('delete',i);
  }
  function insert(afterIdx,row){ if(run('insert',afterIdx,row)) setOpenIns(null); }
  const last=structure.length-1;
  const COLS=6;

  return(
    <div style={{flex:1,display:'flex',flexDirection:'column',overflow:'hidden'}}>
      <div className="view-head">
        <div>
          <div className="view-title">Blind Structure</div>
          <div className="view-sub">Edit the current level and everything after it - changes take effect immediately. Past levels are locked.</div>
        </div>
        {tournament.stack===0&&(
          <div style={{display:'flex',alignItems:'center',gap:8,background:'#0f0c04',border:'1px solid #2a1c06',borderRadius:8,padding:'8px 14px'}}>
            <span style={{fontSize:11,color:'#c8973a',fontWeight:600,whiteSpace:'nowrap'}}>Chips in play</span>
            <input type="number" placeholder={`e.g. ${((tournament.players.length+(tournament.inheritedEntries||0))*25000).toLocaleString()}`}
              defaultValue={tournament.chipsInPlay||''}
              style={{width:130,padding:'4px 8px',background:'#06090a',border:'1px solid #2a1c06',borderRadius:4,color:'#e4f0e8',fontSize:13,outline:'none'}}
              onBlur={e=>{if(onSetChips)onSetChips(e.target.value);}}
              onKeyDown={e=>{if(e.key==='Enter')e.target.blur();}}/>
            <span style={{fontSize:10,color:'#527a5c'}}>chips total</span>
          </div>
        )}
      </div>
      {msg&&<div style={{padding:'6px 24px',fontSize:12,color:msg.err?'#e05a5a':'#c8973a'}} onClick={()=>setMsg(null)}>{msg.err||msg.note}</div>}
      <div style={{flex:1,overflow:'auto',padding:'0 24px 24px'}}>
        <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
          <thead>
            <tr style={{borderBottom:'1px solid #1a2e22'}}>
              <th style={{padding:'8px 10px',textAlign:'left',fontSize:10,letterSpacing:2,textTransform:'uppercase',color:'#3a5a42',fontWeight:600}}>Level</th>
              <th style={{padding:'8px 10px',textAlign:'right',fontSize:10,letterSpacing:2,textTransform:'uppercase',color:'#3a5a42',fontWeight:600}}>SB</th>
              <th style={{padding:'8px 10px',textAlign:'right',fontSize:10,letterSpacing:2,textTransform:'uppercase',color:'#3a5a42',fontWeight:600}}>BB</th>
              <th style={{padding:'8px 10px',textAlign:'right',fontSize:10,letterSpacing:2,textTransform:'uppercase',color:'#3a5a42',fontWeight:600}}>Ante</th>
              <th style={{padding:'8px 10px',textAlign:'right',fontSize:10,letterSpacing:2,textTransform:'uppercase',color:'#3a5a42',fontWeight:600}}>Mins</th>
              <th style={{width:34}}></th>
            </tr>
          </thead>
          <tbody>
            {structure.map((lv,i)=>{
              const isCur=i===curIdx;
              const isPast=i<curIdx;
              const locked=isPast||complete;
              const textColor=isCur?'#e8d8a0':isPast?'#3a5a42':'#b2d4ba';
              const rid=lv._id!=null?lv._id:'i'+i;
              return(
                <React.Fragment key={rid}>
                <tr style={{background:isCur?'#0f0c04':'transparent',borderBottom:'1px solid #0e1a12',borderLeft:isCur?'3px solid #c8973a':'3px solid transparent'}}>
                  <td style={{padding:'6px 10px',color:isCur?'#c8973a':textColor,fontWeight:isCur?700:400}}>
                    {lv.isBreak?'Break':`Level ${lv.level}`}
                    {isCur&&<span style={{fontSize:10,marginLeft:6,color:'#c8973a',fontWeight:700}}>← NOW</span>}
                  </td>
                  {lv.isBreak?(
                    <>
                      <td colSpan={3} style={{padding:'6px 10px',textAlign:'center'}}>
                        <input style={{...inputStyle(isCur,locked),width:200,textAlign:'left'}} type="text" placeholder="Note (e.g. Dinner)" defaultValue={lv.note||''} disabled={locked}
                          onBlur={e=>{if(e.target.value!==(lv.note||''))edit(i,'note',e.target.value);}}
                          onKeyDown={e=>e.key==='Enter'&&e.target.blur()}/>
                      </td>
                      <td style={{padding:'6px 10px',textAlign:'right'}}>
                        <input style={inputStyle(isCur,locked)} type="number" defaultValue={lv.mins} disabled={locked}
                          onBlur={e=>{if(Number(e.target.value)!==lv.mins)edit(i,'mins',e.target.value);}}
                          onKeyDown={e=>e.key==='Enter'&&e.target.blur()}/>
                      </td>
                    </>
                  ):(
                    <>
                      <td style={{padding:'6px 10px',textAlign:'right'}}>
                        <input style={inputStyle(isCur,locked)} type="number" defaultValue={lv.sb} disabled={locked}
                          onBlur={e=>{if(Number(e.target.value)!==lv.sb)edit(i,'sb',e.target.value);}}
                          onKeyDown={e=>e.key==='Enter'&&e.target.blur()}/>
                      </td>
                      <td style={{padding:'6px 10px',textAlign:'right'}}>
                        <input style={inputStyle(isCur,locked)} type="number" defaultValue={lv.bb} disabled={locked}
                          onBlur={e=>{if(Number(e.target.value)!==lv.bb)edit(i,'bb',e.target.value);}}
                          onKeyDown={e=>e.key==='Enter'&&e.target.blur()}/>
                      </td>
                      <td style={{padding:'6px 10px',textAlign:'right'}}>
                        <input style={inputStyle(isCur,locked)} type="number" defaultValue={lv.ante||0} disabled={locked}
                          onBlur={e=>{if(Number(e.target.value)!==(lv.ante||0))edit(i,'ante',e.target.value);}}
                          onKeyDown={e=>e.key==='Enter'&&e.target.blur()}/>
                      </td>
                      <td style={{padding:'6px 10px',textAlign:'right'}}>
                        <input style={inputStyle(isCur,locked)} type="number" defaultValue={lv.mins} disabled={locked}
                          onBlur={e=>{if(Number(e.target.value)!==lv.mins)edit(i,'mins',e.target.value);}}
                          onKeyDown={e=>e.key==='Enter'&&e.target.blur()}/>
                      </td>
                    </>
                  )}
                  <td style={{padding:'4px 6px',textAlign:'center'}}>
                    {i>curIdx&&!complete&&<button className="del-row-btn" title="Delete this row" onClick={()=>del(i)}>✕</button>}
                  </td>
                </tr>
                {i>=curIdx&&i<last&&!complete&&(
                  <tr>
                    <td colSpan={COLS} style={{padding:0,borderBottom:'1px solid #0e1a12'}}>
                      {openIns===i
                        ?<AddLevelPanel structure={structure} afterIdx={i} disabled={complete} title={'Insert after '+structureAfterLabel(lv)} verb="Insert" onInsert={insert} onCancel={()=>setOpenIns(null)}/>
                        :<button title="Insert a level or break after this row" onClick={()=>setOpenIns(i)} style={{display:'block',width:'100%',height:15,lineHeight:'11px',fontSize:11,background:'transparent',border:'none',color:'#2a6a3a',cursor:'pointer',opacity:0.55}}>+</button>}
                    </td>
                  </tr>
                )}
                </React.Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
      {onOp&&<AddLevelPanel structure={structure} afterIdx={last} disabled={complete} title="Add to end of structure" onInsert={insert}/>}
    </div>
  );
}
/* ==== DISPLAY MODEL (single source for the desk full-screen clock and every served display) ==== */
/* Pure: tournament -> plain data. Everything that moves with the clock is NOT in here as a ticking number:
   the clock itself comes from levelEndsAt / pausedSecs in the clock payload, and the next break is stored as
   "minutes after the current level ends" (nextBreakAfter) so it stays right when the clock is paused and resumed. */
function buildDisplayModel(t) {
  const cfg=EVENT_CONFIGS[t.eventType]||null;
  const cur=t.structure[t.currentLevelIdx];
  const nxt=t.structure[t.currentLevelIdx+1];
  const isBreak=!!(cur&&cur.isBreak);
  const isComplete=t.status==='complete';
  const active=t.players.filter(p=>p.status==='active');
  const busted=t.players.filter(p=>p.status==='busted');
  const tablesInUse=[...new Set(active.map(p=>p.tableNum).filter(Boolean))].length;
  const entries=t.players.length;
  const effChips=t.chipsInPlay||(entries*(t.stack||0));
  const avgStack=active.length>0?Math.round(effChips/active.length):0;
  const accent=cfg?cfg.color:'#3dba6f';
  const cumE=t.players.length+(t.inheritedEntries||0);
  const totalChips=t.chipsInPlay||(cumE*(t.stack||0));
  // stats, in display order
  const stats=[];
  stats.push({id:'players',lbl:'Players',val:`${active.length}${cumE>0?`/${cumE}`:''}`,color:accent});
  stats.push({id:'tables',lbl:'Tables',val:tablesInUse||'—'});
  if(avgStack>0) stats.push({id:'avg',lbl:'Avg stack',val:fmt.chips(avgStack),color:'#9b7bce'});
  if(isSatellite(t)){const sx=getSatelliteSeats(t);stats.push({id:'seats',lbl:'Seats',val:sx.seats,color:'#c8973a',sub:fmt.currency(sx.seatValue)+' each'});}
  if(t.bountyPool>0) stats.push({id:'bounty',lbl:'Bounty pool',val:fmt.currency(t.bountyPool),color:'#c8973a'});
  const extraTotal=(t.extraBagCount||0)*1500;
  const netPrize=t.prizePool-extraTotal;
  if(netPrize>0) stats.push({id:'prize',lbl:extraTotal>0?'Net prize pool':'Prize pool',val:fmt.currency(netPrize),color:'#9b7bce'});
  if(extraTotal>0) stats.push({id:'extra',lbl:'Extra bags',val:fmt.currency(extraTotal),color:'#c8973a'});
  if(totalChips>0) stats.push({id:'chips',lbl:'Total chips',val:fmt.chips(totalChips),color:'#527a5c'});
  // next break: minutes of full levels between the end of this level and the next break (null = none ahead)
  let nextBreakAfter=null;
  if(t.structure&&!isComplete){
    let mins=0;
    for(let i=t.currentLevelIdx+1;i<t.structure.length;i++){
      const lv=t.structure[i];
      if(lv.isBreak){nextBreakAfter=mins;break;}
      mins+=lv.mins;
    }
  }
  if(nextBreakAfter!==null) stats.push({id:'nextBreak',lbl:'Next break',color:'#c8973a',fontSize:'2.2vw',after:nextBreakAfter});
  // payouts: satellite shows seats and bubble; others collapse equal amounts into ranges
  let rows=[];
  if(isSatellite(t)){
    const fs=getSatelliteSeats(t);
    rows=[{label:fs.seats+' seat'+(fs.seats===1?'':'s'),seat:true,text:'Seat',top:-1}];
    if(fs.bubblePos) rows.push({label:fmt.ordinal(fs.bubblePos)+' (bubble)',text:fmt.currency(fs.leftover),top:-1});
  } else {
    let src=[];
    if(t.payoutTable&&t.payoutTable.length) src=t.payoutTable;
    else{
      const e=(t.players||[]).length+(t.inheritedEntries||0);
      const pp=t.prizePool||0;
      if(e>0&&pp>0) src=generatePayoutRows(e,pp,t.eventType==='mysteryBounty');
    }
    // Split places (players out in the same hand share the prize): one row at the best place, the shared amount and both names.
    const _grp=resolveSplitGroups(t);
    if(_grp.length){
      const _out=[];
      src.forEach(r=>{const _pos=r.position||0;const _g=_grp.find(x=>_pos>=x.from&&_pos<=x.to);if(!_g){_out.push(r);return;}if(_pos===_g.from)_out.push({...r,amount:_g.share,split:_g});});
      src=_out;
    }
    let i=0;
    while(i<src.length){
      let j=i;
      while(j+1<src.length&&src[j+1].amount===src[i].amount&&!src[j+1].split&&!src[i].split) j++;
      const pi=src[i].position||(i+1), pj=src[j].position||(j+1);
      if(src[i].split){
        rows.push({label:fmt.ordinal(pi)+'=',text:fmt.currency(src[i].amount)+' each',names:src[i].split.names.join(' / '),top:pi<=3?pi-1:-1});
        i=j+1;continue;
      }
      const label=i===j
        ?(pi===1?'1st':pi===2?'2nd':pi===3?'3rd':`${pi}th`)
        :`${pi}${pi===1?'st':pi===2?'nd':pi===3?'rd':'th'}–${pj}${pj===1?'st':pj===2?'nd':pj===3?'rd':'th'}`;
      rows.push({label,text:fmt.currency(src[i].amount),top:pi<=3?pi-1:-1});
      i=j+1;
    }
  }
  return {
    v:1, eventId:t.id, short:cfg?cfg.short:(t.name||''), color:accent, bgDeep:cfg?cfg.bgDeep:'#09180c',
    isMainEvent:!!(cfg&&cfg.isMainEvent), group:cfg?cfg.group:t.name, subtitle:(cfg&&cfg.subtitle)||'',
    levelKind:isComplete?'complete':isBreak?'break':cur?'level':'none',
    levelText:isComplete?'Tournament Complete':isBreak?'Break':cur?`Level ${cur.level}`:'—',
    note:(isBreak&&cur&&cur.note)||'',
    blinds:(cur&&!isBreak&&!isComplete)?[['SB',fmt.chips(cur.sb)],['BB',fmt.chips(cur.bb)],...(cur.ante>0?[['Ante',fmt.chips(cur.ante)]]:[])]:[],
    nextText:nxt?formatNextEntry(nxt):'',
    stats:stats,
    payouts:{published:!!t.payoutsPublished,rows:rows},
  };
}
/* The full-screen clock face, rendered from the model. page = payout page (10 rows per page). */
function ClockFace({model,secs,page}) {
  const m=model;
  const timerColor=secs<=60?'#e05a5a':secs<=300?'#c8973a':'#e4f0e8';
  const posColors=['#f0c040','#c8d0d8','#c87a3a'];
  const pageCount=Math.max(1,Math.ceil(m.payouts.rows.length/10));
  const pageRows=m.payouts.rows.slice(page*10,(page+1)*10);
  return(<>
    {m.isMainEvent&&<img src={N8_LOGO} alt="Natural8" style={{position:'absolute',top:'2vh',right:'2.5vw',height:'6vh',objectFit:'contain',mixBlendMode:'screen',zIndex:10}}/>}
    <div className="fs-name" style={{color:m.color}}>{m.group}</div>
    {m.subtitle&&<div style={{fontSize:'1.2vw',color:'rgba(255,255,255,0.3)',letterSpacing:'0.3em',textTransform:'uppercase',marginBottom:'0.3vh'}}>{m.subtitle}</div>}
    <div className="fs-level" style={{color:m.levelKind==='break'?'#c8973a':m.color}}>{m.levelText}</div>
    {m.note&&<div className="fs-note">{m.note}</div>}
    <div className="fs-clock" style={{color:timerColor}}>{fmt.time(secs)}</div>
    {m.blinds.length>0&&(
      <div className="fs-blinds">
        {m.blinds.map(([lbl,val])=>(
          <div key={lbl} className="fs-blind">
            <div className="fs-blind-lbl">{lbl}</div>
            <div className="fs-blind-val">{val}</div>
          </div>
        ))}
      </div>
    )}
    {m.nextText&&(
      <div className="fs-next">
        <span style={{color:'rgba(255,255,255,0.4)',fontSize:'1.2vw',letterSpacing:'.15em'}}>NEXT &nbsp;</span>
        <span>{m.nextText}</span>
      </div>
    )}
    <div className="fs-stats">
      <img src={SPC_LOGO} alt="SPC" style={{height:'10vh',objectFit:'contain'}}/>
      <div style={{display:'flex',flexDirection:'column',justifyContent:'center',gap:'2.5vh',background:'rgba(0,0,0,0.35)',border:'1px solid rgba(255,255,255,0.07)',borderRadius:10,padding:'2vh 1.8vw'}}>
        {m.stats.map(st=>{
          let val=st.val;
          if(st.id==='nextBreak'){const nb=Math.round(secs/60+st.after);val=nb>=60?`${Math.floor(nb/60)}h ${nb%60}m`:`${nb}m`;}
          const style=st.color?(st.fontSize?{color:st.color,fontSize:st.fontSize}:{color:st.color}):undefined;
          return(<div key={st.id} className="fs-stat"><div className="fs-stat-lbl">{st.lbl}</div><div className="fs-stat-val" style={style}>{val}</div>{st.sub&&<div style={{fontSize:'0.9vw',color:'rgba(255,255,255,0.4)',marginTop:'0.3vh'}}>{st.sub}</div>}</div>);
        })}
      </div>
    </div>
    {m.payouts.published&&pageRows.length>0&&(
      <div style={{position:'absolute',right:'2.5vw',top:'50%',transform:'translateY(-50%)',display:'flex',flexDirection:'column',gap:'1.4vh',alignItems:'flex-end',zIndex:5}}>
        <div style={{fontSize:'1vw',color:'rgba(255,255,255,0.4)',letterSpacing:'0.25em',textTransform:'uppercase',marginBottom:'0.4vh',textAlign:'right'}}>
          Payouts{pageCount>1?` · ${page+1}/${pageCount}`:''}
        </div>
        {pageRows.map((p,i)=>(
          <div key={i} style={{textAlign:'right',display:'flex',alignItems:'baseline',justifyContent:'flex-end',gap:'0.6vw'}}>
            {p.names&&<span style={{fontSize:'1vw',color:'rgba(255,255,255,0.45)'}}>{p.names}</span>}
            <span style={{fontSize:'1.2vw',color:'rgba(255,255,255,0.5)',letterSpacing:'0.1em',textTransform:'uppercase'}}>{p.label}</span>
            <span style={{fontFamily:"'Rajdhani',sans-serif",fontSize:p.top===0?'3vw':p.top===1?'2.5vw':p.top===2?'2.2vw':'1.9vw',fontWeight:700,color:p.top>=0?posColors[p.top]:'#b2d4ba'}}>{p.text}</span>
          </div>
        ))}
      </div>
    )}
  </>);
}

/* ==== CLOCK ==== */
function ClockView({tournament,cur,nxt,activePlayers,bustedPlayers,tablesInUse,secs,clockCls,onToggle,onPrev,onNext,onAdjust,totalEntries,onUpdateBlinds,onRegisterRandom,onBustRandom}) {
  const _evCfg=EVENT_CONFIGS[tournament.eventType]||null;
  const [ctxMenu,setCtxMenu]=useState(null); // {x,y}
  const isBreak=cur&&cur.isBreak;
  const isComplete=tournament.status==='complete';
  const isRunning=tournament.status==='running';
  const clockRef=useRef(null);
  const [isFS,setIsFS]=useState(false);

  function handleContextMenu(e){
    e.preventDefault();
    setCtxMenu({x:e.clientX,y:e.clientY});
  }
  function closeCtx(){ setCtxMenu(null); }
  function ctxRegister(){ closeCtx(); onRegisterRandom&&onRegisterRandom(); }
  function ctxBust(){ closeCtx(); onBustRandom&&onBustRandom(); }
  function ctxToggleClock(){ closeCtx(); onToggle(); }
  useEffect(()=>{
    function onFSChange(){setIsFS(!!document.fullscreenElement);}
    document.addEventListener('fullscreenchange',onFSChange);
    return()=>document.removeEventListener('fullscreenchange',onFSChange);
  },[]);
  useEffect(()=>{
    function onKeyDown(e){
      if(e.code==='Space'&&e.target===document.body){
        e.preventDefault();
        onToggle();
      }
    }
    document.addEventListener('keydown',onKeyDown);
    return()=>document.removeEventListener('keydown',onKeyDown);
  },[onToggle]);
  function toggleFS(){
    if(!document.fullscreenElement) clockRef.current?.requestFullscreen().catch(()=>{});
    else document.exitFullscreen();
  }
  const entries=tournament.players.length;
  const _effChips=tournament.chipsInPlay||(entries*(tournament.stack||0));const avgStack=activePlayers.length>0?Math.round(_effChips/activePlayers.length):0;
  const _fsModel=buildDisplayModel(tournament);
  const [_fsPage,_setFsPage]=useState(0);
  const _fsRows=_fsModel.payouts.rows;
  const _fsPageCountOuter=Math.max(1,Math.ceil(_fsRows.length/10));
  useEffect(()=>{
    if(!tournament||!tournament.payoutsPublished||_fsRows.length<=10)return;
    const t=setInterval(()=>_setFsPage(p=>(p+1)%_fsPageCountOuter),10000);
    return()=>clearInterval(t);
  },[tournament&&tournament.payoutsPublished,_fsPageCountOuter,_fsRows.length]);

  if(isFS) {
    return(
    <div ref={clockRef} className="clock-fs" onContextMenu={handleContextMenu}
      style={{background:`radial-gradient(ellipse at center, ${_fsModel.bgDeep} 0%, #020806 72%)`}}>
      <ClockFace model={_fsModel} secs={secs} page={_fsPage}/>

      {ctxMenu&&(
        <>
          <div style={{position:'fixed',inset:0,zIndex:9998}} onClick={closeCtx} onContextMenu={e=>{e.preventDefault();closeCtx();}}/>
          <div className="ctx-menu" style={{left:Math.min(ctxMenu.x,window.innerWidth-210),top:Math.min(ctxMenu.y,window.innerHeight-130)}}>
            <div className="ctx-label">Quick actions</div>
            <div className="ctx-item" onClick={ctxToggleClock}>
              <span className="ctx-icon">{isRunning?'⏸':'▶'}</span>{isRunning?'Pause clock':'Start clock'}
            </div>
            <div className="ctx-sep"/>
            <div className="ctx-item" onClick={ctxRegister}>
              <span className="ctx-icon">＋</span>Register next player
            </div>
            {activePlayers.length>0&&(
              <div className="ctx-item danger" onClick={ctxBust}>
                <span className="ctx-icon">✕</span>Bust random player
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );}

  return(
    <div ref={clockRef} className="clock-outer" onContextMenu={handleContextMenu}>
      <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',padding:'8px 20px',borderBottom:'1px solid rgba(255,255,255,0.05)',background:'rgba(0,0,0,0.3)',flexShrink:0,gap:12}}>
        <img src={SPC_LOGO} alt="SPC" style={{height:46,objectFit:'contain',flexShrink:0}}/>
        <div style={{textAlign:'center',flex:1}}>
          <div style={{fontFamily:"'Rajdhani',sans-serif",fontSize:17,fontWeight:700,color:'var(--accent,#3dba6f)',letterSpacing:2,lineHeight:1}}>{_evCfg?_evCfg.group:tournament.name}</div>
          {_evCfg&&_evCfg.subtitle&&<div style={{fontSize:10,color:'rgba(255,255,255,0.28)',letterSpacing:2,marginTop:1,textTransform:'uppercase'}}>{_evCfg.subtitle}</div>}
        </div>
        {_evCfg&&_evCfg.isMainEvent
          ?<img src={N8_LOGO} alt="Natural8" style={{height:28,objectFit:'contain',flexShrink:0,mixBlendMode:'screen'}}/>
          :<div style={{width:90,flexShrink:0}}/>
        }
      </div>
      <div className="clock-view">
        <div className={`level-badge ${isBreak?'is-break':''} ${isComplete?'is-complete':''}`}>
          {isComplete?'Tournament Complete':isBreak?'Break':cur?`Level ${cur.level}`:'—'}
        </div>
        {isBreak&&cur&&cur.note&&<div style={{fontSize:10,letterSpacing:2,textTransform:'uppercase',color:'#c8973a80',marginBottom:6,position:'relative'}}>{cur.note}</div>}
        <div className={`clock-num ${clockCls}`}>{fmt.time(secs)}</div>
        {cur&&!isBreak&&!isComplete&&(
          <div className="blinds-row">
            <div className="blind-box"><div className="blind-lbl">Small blind</div><div className="blind-val">{fmt.chips(cur.sb)}</div></div>
            <div className="blind-sep">/</div>
            <div className="blind-box"><div className="blind-lbl">Big blind</div><div className="blind-val">{fmt.chips(cur.bb)}</div></div>
            {cur.ante>0&&<><div className="blind-sep">·</div><div className="blind-box"><div className="blind-lbl">Ante</div><div className="blind-val">{fmt.chips(cur.ante)}</div></div></>}
          </div>
        )}
        {nxt&&(
          <div className="next-bar">
            Next: <strong>{formatNextEntry(nxt)}</strong>
          </div>
        )}
        {!isComplete&&(
          <div className="clock-controls">
            <button className="cc-btn" onClick={onPrev}>⏮ Prev level</button>
            <button className="cc-btn" onClick={()=>onAdjust(-60)}>−1 min</button>
            <button className={`pp-btn ${!isRunning?'paused':''}`} onClick={onToggle}>{isRunning?'⏸ Pause':'▶ Start'}</button>
            <button className="cc-btn" onClick={()=>onAdjust(60)}>+1 min</button>
            <button className="cc-btn" onClick={onNext}>Next level ⏭</button>
            <button className="fs-btn" onClick={toggleFS} style={{marginLeft:8}}>⛶ Fullscreen</button>
          </div>
        )}
      </div>
      <div className="stats-bar">
        {(()=>{
          const cumE=tournament.players.length+(tournament.inheritedEntries||0);
          const cumB=bustedPlayers.length+(tournament.inheritedBusted||0);
          const hasPlayers=activePlayers.length>0||bustedPlayers.length>0||cumE>0||cumB>0;
          const _eff2=tournament.chipsInPlay||(cumE*(tournament.stack||0));const avgStack=activePlayers.length>0
            ?Math.round(_eff2/activePlayers.length)
            :(tournament.stack||0);
          return(<>
            <>
              <div className="stat"><div className="stat-lbl">Players remaining</div><div className="stat-val g">{hasPlayers?`${activePlayers.length}${cumE>0?'/'+cumE:''}`:'—'}</div></div>
              <div className="stat"><div className="stat-lbl">Tables active</div><div className="stat-val">{hasPlayers?tablesInUse:'—'}</div></div>
              <div className="stat"><div className="stat-lbl">Total entries</div><div className="stat-val">{cumE>0?cumE:'—'}</div></div>
              <div className="stat"><div className="stat-lbl">Busted out</div><div className="stat-val r">{cumB>0?cumB:hasPlayers?'0':'—'}</div></div>
            </>
            {tournament.bountyPool>0&&<div className="stat"><div className="stat-lbl">Bounty pool</div><div className="stat-val" style={{color:'#c8973a'}}>{fmt.currency(tournament.bountyPool)}</div></div>}
          {(()=>{const _et=(tournament.extraBagCount||0)*1500;const _np=tournament.prizePool-_et;return(<>
            {_np>0&&<div className="stat"><div className="stat-lbl">{_et>0?'Net prize pool':'Prize pool'}</div><div className="stat-val au">{fmt.currency(_np)}</div></div>}
            {_et>0&&<div className="stat"><div className="stat-lbl">Extra bags</div><div className="stat-val" style={{color:'#c8973a',fontSize:13}}>{fmt.currency(_et)}</div></div>}
          </>);})()}
            {(tournament.chipsInPlay>0||(cumE>0&&tournament.stack>0))&&<div className="stat"><div className="stat-lbl">Total chips</div><div className="stat-val" style={{color:'#527a5c',fontSize:13}}>{fmt.chips(tournament.chipsInPlay||(cumE*tournament.stack))}</div></div>}
            <div className="stat"><div className="stat-lbl">Level</div><div className="stat-val">{tournament.currentLevelIdx+1}/{tournament.structure.length}</div></div>
            <div className="stat"><div className="stat-lbl">Blind</div><div className="stat-val" style={{fontSize:14,paddingTop:4}}>{cur&&!cur.isBreak?`${fmt.chips(cur.sb)}/${fmt.chips(cur.bb)}`:'Break'}</div></div>
            {avgStack>0&&<div className="stat"><div className="stat-lbl">Avg stack</div><div className="stat-val" style={{color:'#9b7bce'}}>{fmt.chips(avgStack)}</div></div>}
          </>);
        })()}
      </div>
    {ctxMenu&&(
      <>
        <div style={{position:'fixed',inset:0,zIndex:9998}} onClick={closeCtx} onContextMenu={e=>{e.preventDefault();closeCtx();}}/>
        <div className="ctx-menu" style={{left:Math.min(ctxMenu.x,window.innerWidth-210),top:Math.min(ctxMenu.y,window.innerHeight-130)}}>
          <div className="ctx-label">Quick actions</div>
          <div className="ctx-item" onClick={ctxRegister}>
            <span className="ctx-icon">＋</span>Register next player
          </div>
          {activePlayers.length>0&&(
            <div className="ctx-item danger" onClick={ctxBust}>
              <span className="ctx-icon">✕</span>Bust random player
            </div>
          )}
        </div>
      </>
    )}
    </div>
  );
}
/* ==== PLAYERS ==== */
function RegistrationBoard({players, onRegister}) {
  const [open, setOpen] = React.useState(true);
  const activeNums = new Set(players.filter(p=>p.status==='active').map(p=>p.name));
  const bustedNums = new Set(players.filter(p=>p.status==='busted').map(p=>p.name));
  const total = 400;
  const activeCount = activeNums.size;
  const bustedCount = bustedNums.size;
  const available = total - activeCount - bustedCount;
  return(
    <div className="reg-board-wrap">
      <div className="reg-board-header" onClick={()=>setOpen(o=>!o)}>
        <span className="reg-board-title">Player board 001–400</span>
        <span className="reg-board-stats">
          <span style={{color:'#3dba6f'}}>{activeCount} active</span>
          {bustedCount>0&&<span style={{color:'#e05a5a',marginLeft:8}}>{bustedCount} busted</span>}
          <span style={{marginLeft:8}}>{available} available</span>
          <span style={{marginLeft:12,color:'#3a5a42'}}>{open?'▲':'▼'}</span>
        </span>
      </div>
      {open&&(
        <div className="reg-board-grid">
          {Array.from({length:total},(_,i)=>{
            const num=String(i+1).padStart(3,'0');
            const isActive=activeNums.has(num);
            const isBusted=bustedNums.has(num);
            return(
              <button
                key={num}
                className={`reg-num ${isActive?'is-active':isBusted?'is-busted':''}`}
                onClick={()=>!isActive&&!isBusted&&onRegister(num)}
                disabled={isActive||isBusted}
                title={isActive?`Player ${num} — active`:isBusted?`Player ${num} — busted`:`Register player ${num}`}
              >{num}</button>
            );
          })}
        </div>
      )}
    </div>
  );
}
function PlayersView({tournament,activePlayers,bustedPlayers,onAdd,onAddMany,onBust,onBustMany,onUndoBust,onSwapBust,onRemovePhantomBust,onRename,onRemove,modal,setModal}) {
  const [search,setSearch]=useState('');
  const [swapSearch,setSwapSearch]=useState('');
  const [swapIntendedId,setSwapIntendedId]=useState(null);
  const [newName,setNewName]=useState('');
  const [bulkText,setBulkText]=useState('');
  const [bulkCount,setBulkCount]=useState('');
  const [testOpen,setTestOpen]=useState(false);
  const [rangeFrom,setRangeFrom]=useState('');
  const [rangeTo,setRangeTo]=useState('');
  const [bulkBustCount,setBulkBustCount]=useState('');
  const [editId,setEditId]=useState(null);
  const [editName,setEditName]=useState('');
  const [showBusted,setShowBusted]=useState(true);

  function exportToCSV(){
    const rows=[['Name','Status','Table','Seat','Registered']];
    const all=[...tournament.players].sort((a,b)=>(a.registeredAt||0)-(b.registeredAt||0));
    all.forEach(p=>{
      const time=p.registeredAt?new Date(p.registeredAt).toLocaleTimeString():'';
      rows.push([p.name,p.status,p.tableNum?'Table '+p.tableNum:'',p.seatNum?'Seat '+p.seatNum:'',time]);
    });
    const csv=rows.map(r=>r.map(v=>'"'+(String(v||'').replace(/"/g,'""'))+'"').join(',')).join('\n');
    const defaultName=(tournament.name||'players').replace(/\s+/g,'_')+'.csv';
    if(window.electronAPI&&window.electronAPI.showSaveDialog){
      window.electronAPI.showSaveDialog({
        defaultPath:defaultName,
        filters:[{name:'CSV Files',extensions:['csv']},{name:'All Files',extensions:['*']}]
      }).then(function(result){
        if(!result.canceled&&result.filePath){
          window.electronAPI.writeFile(result.filePath,csv);
        }
      });
    } else {
      const blob=new Blob([csv],{type:'text/csv'});
      const url=URL.createObjectURL(blob);
      const a=document.createElement('a');
      a.href=url;a.download=defaultName;
      a.click();URL.revokeObjectURL(url);
    }
  }

  function handleAdd(){const n=newName.trim();if(!n)return;onAdd(n);setNewName('');}
  function handleBulk(){const names=bulkText.split('\n').map(s=>s.trim()).filter(Boolean);if(names.length){onAddMany(names);setBulkText('');setModal(null);}}
  function handleBulkBust(){
    const count=parseInt(bulkBustCount)||0;
    if(count<1)return;
    // Bust the last `count` active players by registration number (highest first)
    const active=tournament.players
      .filter(p=>p.status==='active')
      .sort((a,b)=>parseInt(b.name||0)-parseInt(a.name||0));
    const toBust=active.slice(0,count).map(p=>p.id);
    if(toBust.length>0){onBustMany(toBust);setBulkBustCount('');}
  }
  function handleBulkRegister(){
    const count=parseInt(bulkCount)||0;
    if(count<1)return;
    const registered=new Set(tournament.players.map(p=>p.name));
    const toAdd=[];
    for(let i=1;i<=700&&toAdd.length<count;i++){
      const num=String(i).padStart(3,'0');
      if(!registered.has(num))toAdd.push(num);
    }
    if(toAdd.length>0){onAddMany(toAdd);setBulkCount('');}
  }
  function handleRangeRegister(){
    const from=parseInt(rangeFrom)||0;const to=parseInt(rangeTo)||0;
    if(from<1||to<from)return;
    const registered=new Set(tournament.players.map(p=>p.name));
    const toAdd=[];
    for(let i=from;i<=to&&i<=700;i++){
      const num=String(i).padStart(3,'0');
      if(!registered.has(num))toAdd.push(num);
    }
    if(toAdd.length>0){onAddMany(toAdd);setRangeFrom('');setRangeTo('');}
  }

  const sorted=[...tournament.players].sort((a,b)=>{
    if(a.status!==b.status)return a.status==='active'?-1:1;
    if(a.tableNum!==b.tableNum)return(a.tableNum||99)-(b.tableNum||99);
    return(a.seatNum||99)-(b.seatNum||99);
  });
  const filtered=sorted.filter(p=>{
    if(!showBusted&&p.status==='busted')return false;
    return p.name.toLowerCase().includes(search.toLowerCase());
  });
  const posLabel=pos=>{if(pos===1)return'1st';if(pos===2)return'2nd';if(pos===3)return'3rd';return pos+'th';};
  // Same amount rule as the Payouts tab / commit payload: deal amount over raw when a deal was made.
  function payoutForPosition(pos){
    const row=effectivePayoutTable(tournament).find(r=>r.position===pos);
    if(!row)return 0;
    return(tournament.dealMade&&row.dealAmount!=null)?row.dealAmount:(row.amount||0);
  }
  const _satInfo=isSatellite(tournament)?getSatelliteSeats(tournament):null;
  const seatTag=pos=>(_satInfo&&pos!=null&&pos<=_satInfo.seats)?<> · <strong style={{color:'#3dba6f'}}>Seat</strong></>:null;
  const swapWrong=modal&&modal.type==='swap'?tournament.players.find(p=>p.id===modal.wrongId):null;
  const swapCandidates=swapWrong?tournament.players
    .filter(p=>p.id!==swapWrong.id&&(p.status==='active'||p.status==='busted'))
    .filter(p=>p.name.toLowerCase().includes(swapSearch.toLowerCase()))
    .sort((a,b)=>a.status!==b.status?(a.status==='active'?-1:1):a.name.localeCompare(b.name))
    .slice(0,30):[];
  const swapIntended=swapWrong?tournament.players.find(p=>p.id===swapIntendedId):null;

  // Phantom-bust removal preview. simulateRemovePhantomBust is the SAME function the reducer commits
  // with (02_utils.js) - the preview can never show something different from what Confirm actually does.
  const phantomTarget=modal&&modal.type==='phantom'?tournament.players.find(p=>p.id===modal.id):null;
  const phantomSim=phantomTarget?simulateRemovePhantomBust(tournament.players,phantomTarget.id):null;
  function phantomSeatPreview(x){
    return restoreSeat(tournament,[x.id],x.prevTableNum,x.prevSeatNum);   // same function the reducer commits with
  }
  function positionNameGroups(players){
    const fp=getFinishingPositions(players);
    const groups={};
    Object.keys(fp).forEach(n=>{(groups[fp[n].position]=groups[fp[n].position]||[]).push(n);});
    return groups;
  }
  const phantomShiftRows=phantomTarget?tournament.players
    .filter(p=>p.status==='busted'&&p.bustPosition!=null&&p.bustPosition<phantomTarget.bustPosition)
    .sort((a,b)=>a.bustPosition-b.bustPosition)
    .map(p=>({id:p.id,name:p.name,before:p.bustPosition,after:p.bustPosition+1})):[];
  const phantomMoney=(()=>{
    if(!phantomTarget||!phantomSim)return{rows:[],bubbleOut:[],bubbleIn:[]};
    if(isSatellite(tournament)){
      const _ss=getSatelliteSeats(tournament);
      const _bg=positionNameGroups(tournament.players), _ag=positionNameGroups(phantomSim);
      const _seatSet=g=>{const o=new Set();for(let k=1;k<=_ss.seats;k++)(g[k]||[]).forEach(n=>o.add(n));return o;};
      const _actSeat=(pl,o)=>{const a=[...new Set(pl.filter(p=>p.status==='active').map(p=>p.name))];if(a.length>0&&a.length<=_ss.seats)a.forEach(n=>o.add(n));return o;};
      const _bs=_actSeat(tournament.players,_seatSet(_bg)), _as=_actSeat(phantomSim,_seatSet(_ag));
      const _rows=[];
      if(_ss.bubblePos){
        const _bl=(_bg[_ss.bubblePos]||[]).join(', ')||'Not yet determined', _al=(_ag[_ss.bubblePos]||[]).join(', ')||'Not yet determined';
        if(_bl!==_al)_rows.push({pos:_ss.bubblePos,amt:_ss.leftover,beforeLabel:_bl,afterLabel:_al,changed:true,bubble:true});
      }
      return {rows:_rows,bubbleOut:[..._bs].filter(n=>!_as.has(n)),bubbleIn:[..._as].filter(n=>!_bs.has(n)),satellite:true};
    }
    const beforeGroups=positionNameGroups(tournament.players);
    const afterGroups=positionNameGroups(phantomSim);
    const beforeWinner=getWinnerName(tournament.players);
    const afterWinner=getWinnerName(phantomSim);
    const label=names=>names.length>1?`${names.length} players (!)`:(names[0]||'Not yet determined');
    const beforePaid=new Set(), afterPaid=new Set();
    const rows=(tournament.payoutTable||[]).map(r=>{
      const pos=r.position;
      const amt=(tournament.dealMade&&r.dealAmount!=null)?r.dealAmount:(r.amount||0);
      const beforeNames=pos===1?(beforeWinner?[beforeWinner]:[]):(beforeGroups[pos]||[]);
      const afterNames=pos===1?(afterWinner?[afterWinner]:[]):(afterGroups[pos]||[]);
      beforeNames.forEach(n=>beforePaid.add(n));
      afterNames.forEach(n=>afterPaid.add(n));
      const beforeLabel=label(beforeNames), afterLabel=label(afterNames);
      return {pos,amt,beforeLabel,afterLabel,changed:beforeLabel!==afterLabel};
    }).filter(r=>r.changed);
    // Explicit bubble callout, separate from the per-position rows above - a player whose name simply
    // no longer appears at ANY paid position (or newly appears at one) is easy to miss in the row diff.
    const bubbleOut=[...beforePaid].filter(n=>!afterPaid.has(n));
    const bubbleIn=[...afterPaid].filter(n=>!beforePaid.has(n));
    return {rows,bubbleOut,bubbleIn};
  })();

  return(
    <div className="players-view">
      <div className="view-head">
        <div><div className="view-title">Players</div><div className="view-sub">{activePlayers.length} active · {bustedPlayers.length} busted · {tournament.players.length} total</div></div>
        <button className="btn-sec" style={{fontSize:12,padding:'5px 12px'}} onClick={exportToCSV} title="Download player list as CSV">↓ Export CSV</button>
        <div className="btn-row">
          <button className="btn-sec" onClick={()=>setShowBusted(b=>!b)}>{showBusted?'Hide':'Show'} busted</button>
          {bustedPlayers.length>0&&<button className="btn-sec" style={{borderColor:'#c87a3a',color:'#c87a3a'}} onClick={onUndoBust}>↩ Undo bust</button>}
          <button className="btn-sec" onClick={()=>setModal({type:'bulk'})}>Bulk add</button>
        </div>
      </div>
      <div onClick={()=>setTestOpen(o=>!o)} style={{cursor:'pointer',padding:'8px 24px',fontSize:11,letterSpacing:2,textTransform:'uppercase',color:'#527a5c',borderBottom:'1px solid #0e1a12',userSelect:'none'}}>{testOpen?'▾':'▸'} Testing tools <span style={{letterSpacing:0,textTransform:'none',color:'#3a5a42'}}>(player board, bulk register / range / bulk bust)</span></div>
      {testOpen&&<RegistrationBoard players={tournament.players} onRegister={name=>onAdd(name)}/>}
      <div className="quick-add">
      {testOpen&&(<>
        <div style={{display:'flex',alignItems:'center',gap:7}}>
          <input
            className="qa-input"
            type="number" min="1" max="400"
            placeholder="e.g. 50"
            value={bulkCount}
            onChange={e=>setBulkCount(e.target.value)}
            onKeyDown={e=>{if(e.key==='Enter')handleBulkRegister();}}
            style={{width:80,textAlign:'center'}}
          />
          <button className="btn-primary" onClick={handleBulkRegister} style={{whiteSpace:'nowrap'}}>
            Bulk register{bulkCount&&parseInt(bulkCount)>0?` ${parseInt(bulkCount)}`:''}
          </button>
        </div>
        <div style={{display:'flex',alignItems:'center',gap:5,marginLeft:10,paddingLeft:16,borderLeft:'1px solid #152018'}}>
          <input className="qa-input" type="number" min="1" max="400" placeholder="from" value={rangeFrom}
            onChange={e=>setRangeFrom(e.target.value)} style={{width:60,textAlign:'center'}}/>
          <span style={{color:'#3a5a42',fontSize:12}}>–</span>
          <input className="qa-input" type="number" min="1" max="400" placeholder="to" value={rangeTo}
            onChange={e=>setRangeTo(e.target.value)}
            onKeyDown={e=>{if(e.key==='Enter')handleRangeRegister();}}
            style={{width:60,textAlign:'center'}}/>
          <button className="btn-primary" onClick={handleRangeRegister} style={{whiteSpace:'nowrap'}}>
            Range{rangeFrom&&rangeTo?` ${rangeFrom}–${rangeTo}`:''}
          </button>
        </div>
        <div style={{display:'flex',alignItems:'center',gap:7,marginLeft:10,paddingLeft:16,borderLeft:'1px solid #152018'}}>
          <input
            className="qa-input"
            type="number" min="1" max="400"
            placeholder="e.g. 10"
            value={bulkBustCount}
            onChange={e=>setBulkBustCount(e.target.value)}
            onKeyDown={e=>{if(e.key==='Enter')handleBulkBust();}}
            style={{width:80,textAlign:'center'}}
          />
          <button
            className="btn-danger-sm"
            onClick={handleBulkBust}
            style={{whiteSpace:'nowrap',padding:'7px 14px',fontSize:13,fontFamily:"'Rajdhani',sans-serif",fontWeight:700}}
          >
            Bulk bust{bulkBustCount&&parseInt(bulkBustCount)>0?` ${parseInt(bulkBustCount)}`:''}
          </button>
        </div>
      </>)}
        <input className="qa-input" placeholder="Search..." value={search} onChange={e=>setSearch(e.target.value)} style={{marginLeft:'auto',width:180}}/>
      </div>
      <div className="players-wrap">
        <table className="ptable">
          <thead><tr><th>#</th><th>Name</th><th>Table</th><th>Seat</th><th>Status</th><th>Finish</th><th></th></tr></thead>
          <tbody>
            {filtered.length===0&&<tr><td colSpan="7" className="empty-state">No players yet — add one above or use Bulk add</td></tr>}
            {filtered.map((p,i)=>(
              <tr key={p.id} className={p.status==='busted'?'busted-row':''}>
                <td style={{color:'#7aaa82',fontSize:12,fontWeight:500}}>{i+1}</td>
                <td style={{fontWeight:500}}>
                  {editId===p.id
                    ?<input className="qa-input" style={{padding:'3px 8px',fontSize:12,width:140}} value={editName} onChange={e=>setEditName(e.target.value)} onKeyDown={e=>{if(e.key==='Enter'){onRename(p.id,editName);setEditId(null);}}} autoFocus/>
                    :<span onDoubleClick={()=>{setEditId(p.id);setEditName(p.name);}} title="Double-click to rename">{p.name}{pf(p)}</span>
                  }
                </td>
                <td>{p.tableNum?`Table ${p.tableNum}`:'—'}</td>
                <td>{p.seatNum?`Seat ${p.seatNum}`:'—'}</td>
                <td><span className={`badge ${p.status}`}>{p.status==='active'?'● Active':'✕ Busted'}</span></td>
                <td style={{color:'#527a5c',fontSize:11}}>{p.bustPosition?posLabel(p.bustPosition):p.status==='active'?'—':'1st'}</td>
                <td style={{display:'flex',gap:6}}>
                  {p.status==='active'&&<button className="btn-danger-sm" onClick={()=>onBust(p.id)}>Bust out</button>}
                  {p.status==='busted'&&onSwapBust&&<button className="btn-sec" style={{fontSize:12,fontWeight:600,padding:'4px 9px',borderColor:'#5a8ac8',color:'#9dc0f0',background:'rgba(90,138,200,0.14)'}} onClick={()=>{setSwapIntendedId(null);setSwapSearch('');setModal({type:'swap',wrongId:p.id});}} title="Floor busted the wrong player? Correct it here.">Wrong player?</button>}
                  {p.status==='busted'&&onRemovePhantomBust&&<button className="btn-sec" style={{fontSize:12,fontWeight:600,padding:'4px 9px',borderColor:'#c87a3a',color:'#eaa76c',background:'rgba(200,122,58,0.14)'}} onClick={()=>setModal({type:'phantom',id:p.id})} title="No elimination actually happened - this player was never really out. Removes the bust and shifts every finer position to close the gap.">Bust didn't happen</button>}
                  {onRemove&&<button className="btn-danger-sm" style={{background:'transparent',borderColor:'#3a2020',color:'#8a4040',fontSize:11}} onClick={()=>{if(confirm(`Remove ${p.name} entirely from this tournament?`))onRemove(p.id);}}>Remove</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {modal&&modal.type==='bulk'&&(
        <div className="modal-bg" onClick={()=>setModal(null)}>
          <div className="modal" onClick={e=>e.stopPropagation()}>
            <div className="modal-title">Bulk add players</div>
            <div className="modal-sub">One player name per line</div>
            <textarea className="form-input" rows={12} placeholder={"Alice Tan\nBob Lim\nCharlie Wong\n..."} value={bulkText} onChange={e=>setBulkText(e.target.value)} style={{resize:'vertical',flex:1}}/>
            <div className="modal-actions">
              <button className="btn-sec" onClick={()=>setModal(null)}>Cancel</button>
              <button className="btn-primary" onClick={handleBulk}>Add {bulkText.split('\n').filter(s=>s.trim()).length} players</button>
            </div>
          </div>
        </div>
      )}
      {modal&&modal.type==='swap'&&swapWrong&&(
        <div className="modal-bg" onClick={()=>setModal(null)}>
          <div className="modal" onClick={e=>e.stopPropagation()}>
            <div className="modal-title">Correct a wrong bust</div>
            <div className="modal-sub">{swapWrong.name} was recorded finishing {posLabel(swapWrong.bustPosition)}. Who should it have been?</div>
            {!swapIntended?(
              <>
                <input className="qa-input" autoFocus placeholder="Search active or busted players..." value={swapSearch} onChange={e=>setSwapSearch(e.target.value)} style={{width:'100%',marginBottom:8}}/>
                <div style={{maxHeight:260,overflowY:'auto',border:'1px solid #1a2e22',borderRadius:6}}>
                  {swapCandidates.length===0&&<div style={{padding:12,color:'#3a5a42',fontSize:12}}>No matching players.</div>}
                  {swapCandidates.map(p=>(
                    <div key={p.id} onClick={()=>setSwapIntendedId(p.id)}
                      style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'8px 12px',borderBottom:'1px solid #0e1a12',cursor:'pointer'}}
                      onMouseEnter={e=>e.currentTarget.style.background='#112016'} onMouseLeave={e=>e.currentTarget.style.background='transparent'}>
                      <span style={{color:'#e4f0e8',fontSize:13}}>{p.name}{pf(p)}</span>
                      <span style={{fontSize:11,color:p.status==='active'?'#3dba6f':'#c87a3a'}}>{p.status==='active'?`Active · T${p.tableNum||'?'} S${p.seatNum||'?'}`:`Busted ${posLabel(p.bustPosition)}`}</span>
                    </div>
                  ))}
                </div>
                <div className="modal-actions"><button className="btn-sec" onClick={()=>setModal(null)}>Cancel</button></div>
              </>
            ):(
              <>
                <div style={{background:'#0b1610',border:'1px solid #1a2e22',borderRadius:8,padding:14,fontSize:13,color:'#b2d4ba',lineHeight:1.6}}>
                  {swapIntended.status==='active'?(
                    <>
                      <strong style={{color:'#e4f0e8'}}>{swapIntended.name}</strong> will be recorded as finishing <strong style={{color:'#e4f0e8'}}>{posLabel(swapWrong.bustPosition)}</strong>
                      {seatTag(swapWrong.bustPosition)}{payoutForPosition(swapWrong.bustPosition)>0&&<> · <strong style={{color:'#3dba6f'}}>{fmt.currency(payoutForPosition(swapWrong.bustPosition))}</strong></>}.
                      <br/><strong style={{color:'#e4f0e8'}}>{swapWrong.name}</strong> returns to play.
                    </>
                  ):(
                    <>
                      <strong style={{color:'#e4f0e8'}}>{swapIntended.name}</strong> will be recorded as finishing <strong style={{color:'#e4f0e8'}}>{posLabel(swapWrong.bustPosition)}</strong>
                      {seatTag(swapWrong.bustPosition)}{payoutForPosition(swapWrong.bustPosition)>0&&<> · <strong style={{color:'#3dba6f'}}>{fmt.currency(payoutForPosition(swapWrong.bustPosition))}</strong></>}.
                      <br/><strong style={{color:'#e4f0e8'}}>{swapWrong.name}</strong> will be recorded as finishing <strong style={{color:'#e4f0e8'}}>{posLabel(swapIntended.bustPosition)}</strong>
                      {seatTag(swapIntended.bustPosition)}{payoutForPosition(swapIntended.bustPosition)>0&&<> · <strong style={{color:'#3dba6f'}}>{fmt.currency(payoutForPosition(swapIntended.bustPosition))}</strong></>}.
                      <br/>Both stay busted - only their finishing positions trade.
                    </>
                  )}
                </div>
                <div className="modal-actions">
                  <button className="btn-sec" onClick={()=>setSwapIntendedId(null)}>Back</button>
                  <button className="btn-primary" onClick={()=>{onSwapBust(swapWrong.id,swapIntended.id);setModal(null);}}>Confirm correction</button>
                </div>
              </>
            )}
          </div>
        </div>
      )}
      {modal&&modal.type==='phantom'&&phantomTarget&&(()=>{
        const seat=phantomSeatPreview(phantomTarget);
        return(
        <div className="modal-bg" onClick={()=>setModal(null)}>
          <div className="modal" onClick={e=>e.stopPropagation()}>
            <div className="modal-title">Bust didn't happen</div>
            <div className="modal-sub">Asserts no elimination occurred - {phantomTarget.name}'s {posLabel(phantomTarget.bustPosition)}-place bust is removed and every finer finish shifts down one place to close the gap. This is different from "Wrong player?", which just relabels a real elimination.</div>
            <div style={{background:'#0b1610',border:'1px solid #1a2e22',borderRadius:8,padding:14,fontSize:13,color:'#b2d4ba',lineHeight:1.6,marginTop:10}}>
              <strong style={{color:'#e4f0e8'}}>{phantomTarget.name}</strong> returns to play at <strong style={{color:'#e4f0e8'}}>{seat.tableNum?`Table ${seat.tableNum} Seat ${seat.seatNum}`:'Awaiting seats'}</strong>{seat.tableNum?(seat.why?` (${seat.why}).`:'.'):` (${seat.why?seat.why+', ':''}no free seat).`}
            </div>
            <div style={{marginTop:14,fontSize:11,letterSpacing:1,textTransform:'uppercase',color:'#7aaa82',fontWeight:600}}>
              Position changes {phantomShiftRows.length>0?`(${phantomShiftRows.length})`:''}
            </div>
            {phantomShiftRows.length===0?(
              <div style={{fontSize:12,color:'#3a5a42',marginTop:6}}>No one else's finish is affected.</div>
            ):(
              <div style={{maxHeight:220,overflowY:'auto',border:'1px solid #1a2e22',borderRadius:6,marginTop:6}}>
                {phantomShiftRows.map(r=>(
                  <div key={r.id} style={{display:'flex',justifyContent:'space-between',padding:'6px 12px',borderBottom:'1px solid #0e1a12',fontSize:12,color:'#b2d4ba'}}>
                    <span>{r.name}</span>
                    <span>{posLabel(r.before)} → {posLabel(r.after)}</span>
                  </div>
                ))}
              </div>
            )}
            <div style={{marginTop:14,fontSize:11,letterSpacing:1,textTransform:'uppercase',color:'#c8973a',fontWeight:600}}>Money movement</div>
            {phantomMoney.rows.length===0&&(!phantomMoney.satellite||(phantomMoney.bubbleOut.length===0&&phantomMoney.bubbleIn.length===0))?(
              <div style={{fontSize:12,color:'#3dba6f',marginTop:6}}>No payouts affected.</div>
            ):(
              <>
                {phantomMoney.bubbleOut.map(name=>(
                  <div key={'out-'+name} style={{marginTop:6,fontSize:13,color:'#e05a5a',fontWeight:700}}>⚠ {name} {phantomMoney.satellite?'moves out of a seat':'moves OUT of the money'}</div>
                ))}
                {phantomMoney.bubbleIn.map(name=>(
                  <div key={'in-'+name} style={{marginTop:6,fontSize:13,color:'#3dba6f',fontWeight:700}}>⚠ {name} {phantomMoney.satellite?'moves into a seat':'moves INTO the money'}</div>
                ))}
                <div style={{border:'1px solid #2a1c06',borderRadius:6,marginTop:8,background:'#0f0c04'}}>
                  {phantomMoney.rows.map(r=>(
                    <div key={r.pos} style={{padding:'8px 12px',borderBottom:'1px solid #1a1004',fontSize:12,color:'#e8d8a0'}}>
                      <strong>{posLabel(r.pos)}{r.bubble?' (bubble payout)':''} · {fmt.currency(r.amt)}</strong> — was {r.beforeLabel}, now <strong style={{color:'#c8973a'}}>{r.afterLabel}</strong>
                    </div>
                  ))}
                </div>
              </>
            )}
            <div className="modal-actions">
              <button className="btn-sec" onClick={()=>setModal(null)}>Cancel</button>
              <button className="btn-primary" onClick={()=>{onRemovePhantomBust(phantomTarget.id);setModal(null);}}>Confirm - remove this bust</button>
            </div>
          </div>
        </div>
        );
      })()}
    </div>
  );
}
function TablesView({takenElsewhere,tournament,activePlayers,onBalance,onOpen,onCloseConfirm,onMove,onSwap,onUnseat,onAssign,onSeatAll,onRemove,onLock,onRedraw,onRedrawFinal,onUpdateChipCount,onExportSeating}) {
  const [selectedPlayer,setSelectedPlayer] = useState(null);
  const [closeMode,setCloseMode] = useState(null);
  const [breakMode,setBreakMode] = useState(null); // {closingTable, assignments:{id:{tableNum,seatNum}}}
  const [chipMode,setChipMode] = useState(false);
  const [openMode,setOpenMode] = useState(false);
  const [searchQ,setSearchQ] = useState('');
  const [unseatAsk,setUnseatAsk] = useState(null); // {id,name,tableNum,seatNum}
  const [waitAsk,setWaitAsk] = useState(null); // id of the awaiting player choosing Auto / Choose
  const searchMatch=searchQ.trim().length>0?activePlayers.filter(p=>p.name.toLowerCase().includes(searchQ.toLowerCase())):[];
  const startTable = tournament.startTable||1;
  const maxTables = tournament.maxTables||15;
  const locks = tournament.seatLocks||{};
  const evCfg = EVENT_CONFIGS[tournament.eventType]||null;
  const isMultiDay = evCfg && (evCfg.group==='Main Event'||evCfg.group==='Mini Roller');

  const tables={};
  activePlayers.forEach(p=>{if(openSeatOf(tournament,p)){if(!tables[p.tableNum])tables[p.tableNum]=[];tables[p.tableNum].push(p);}});
  const allTableNums = getTableNumbers(tournament);
  const unseated=awaitingPlayers(tournament);

  // --- Close table logic ---
  function startCloseTable(){
    if(maxTables<=1){alert('Cannot close — only one table remaining.');return;}
    // Open table picker first — no assignments yet
    setCloseMode({choosingTable:true,closingTable:null,assignments:{},displaced:[]});
  }

  function selectTableToClose(tNum){
    const tNumN=Number(tNum);
    const displaced=(tables[tNumN]||[]);
    // Same check and wording as the floor's Break (locks included)
    const check=computeBreakAssignments({closingTable:tNumN,players:activePlayers,tableNumbers:allTableNums,seatsPerTable:tournament.seatsPerTable||9,seatLocks:locks});
    if(!check.ok){alert(breakRefusalText(tNumN,check)+'.');return;}
    const assignments={};
    displaced.forEach(p=>{assignments[p.id]={tableNum:'',seatNum:''};});
    setCloseMode({choosingTable:false,closingTable:tNumN,assignments,displaced});
  }

  function setAssignment(playerId,field,val){
    setCloseMode(cm=>{
      const cur=cm.assignments[playerId]||{tableNum:'',seatNum:''};
      const updated=field==='tableNum'
        ?{tableNum:Number(val)||'',seatNum:''}
        :{...cur,seatNum:Number(val)||''};
      return{...cm,assignments:{...cm.assignments,[playerId]:updated}};
    });
  }

  function confirmClose(){
    const {closingTable,assignments,displaced}=closeMode;
    if(!closingTable||!displaced){return;}
    for(const p of displaced){
      const a=assignments[p.id];
      if(!a||!a.tableNum||!a.seatNum){alert(`Please assign a table and seat for ${p.name}.`);return;}
    }
    const taken=new Set();
    for(const p of displaced){
      const a=assignments[p.id];
      const key=a.tableNum+'-'+a.seatNum;
      if(taken.has(key)){alert('Two players assigned to the same seat. Please fix.');return;}
      const occupant=activePlayers.find(ap=>ap.tableNum===a.tableNum&&ap.seatNum===a.seatNum&&!displaced.find(d=>d.id===ap.id));
      if(occupant){alert(`Seat ${a.seatNum} at Table ${a.tableNum} is occupied by ${occupant.name}.`);return;}
      taken.add(key);
    }
    const assList=displaced.map(p=>({playerId:p.id,tableNum:assignments[p.id].tableNum,seatNum:assignments[p.id].seatNum}));
    const plan=planBreak(tournament,closingTable,assList);
    if(!plan.ok){alert(plan.gone?`Table ${closingTable} is already closed.`:breakRefusalText(closingTable,plan)+'.');setCloseMode(null);return;}
    if(plan.reassigned&&!confirm('Seats changed since you picked them. Close Table '+closingTable+' with automatic seats instead?'))return;
    onCloseConfirm(plan.assignments,closingTable);
    setCloseMode(null);
  }

  // --- Seat move logic ---
  function handleSeatClick(p){
    if(closeMode)return;
    setUnseatAsk(null);
    if(!selectedPlayer||selectedPlayer.isAssign){setSelectedPlayer({id:p.id,name:p.name,tableNum:p.tableNum,seatNum:p.seatNum});}
    else if(selectedPlayer.id===p.id){setSelectedPlayer(null);}
    else{onSwap(selectedPlayer.id,p.id);setSelectedPlayer(null);}
  }
  function handleEmptySeatClick(tNum,seat){
    if(!selectedPlayer)return;
    const lk=locks[tNum+'-'+seat];
    if(lk==='move'||lk==='all')return;
    if(selectedPlayer.isAssign){
      const problem=seatProblem(tournament,tNum,seat,{[selectedPlayer.id]:true});
      if(problem)alert(seatRefusalText(problem,tNum,seat));else onAssign(selectedPlayer.id,tNum,seat);
    }else onMove(selectedPlayer.id,tNum,seat);
    setSelectedPlayer(null);setUnseatAsk(null);
  }
  function askUnseat(){const p=activePlayers.find(x=>x.id===selectedPlayer.id);if(p&&openSeatOf(tournament,p))setUnseatAsk({id:p.id,name:p.name,tableNum:p.tableNum,seatNum:p.seatNum});}
  function confirmUnseat(){onUnseat(unseatAsk.id,{tableNum:unseatAsk.tableNum,seatNum:unseatAsk.seatNum});setUnseatAsk(null);setSelectedPlayer(null);}
  function autoSeatWaiting(p){
    if(!findSeat(tournament.players,allTableNums,tournament.seatsPerTable||9,locks).tableNum){alert('No free seat for '+p.name+'. Open a table or free a seat.');return;}
    onAssign(p.id);setWaitAsk(null);
  }
  function cycleLock(tNum,seat,e){e.stopPropagation();const key=tNum+'-'+seat;const cur=locks[key]||'none';const cycle=['none','move','reg','all'];const next=cycle[(cycle.indexOf(cur)+1)%cycle.length];onLock(tNum,seat,next);}
  function lockLabel(lk){if(lk==='move')return{text:'M',color:'#c8973a'};if(lk==='reg')return{text:'R',color:'#5a8ac8'};if(lk==='all')return{text:'L',color:'#c85a5a'};return null;}

  // Get available seats for close table assignment (excluding already assigned in this session)
  function getAvailableSeats(targetTable){
    if(!targetTable)return[];
    const {closingTable,assignments}=closeMode;
    const alreadyAssigned=Object.values(assignments).filter(a=>a.tableNum===targetTable&&a.seatNum).map(a=>a.seatNum);
    const occupied=(tables[targetTable]||[]).filter(p=>!closeMode.displaced.find(d=>d.id===p.id)).map(p=>p.seatNum);
    const taken=new Set([...alreadyAssigned,...occupied]);
    const seats=[];
    for(let s=1;s<=(tournament.seatsPerTable||9);s++){const lk=locks[targetTable+'-'+s];if(!taken.has(s)&&lk!=='move'&&lk!=='all')seats.push(s);}
    return seats;
  }

  function startBreakTable(){if(maxTables<=1){alert('Only one table.');return;}setBreakMode({stage:'pick'});}
  function selectTableToBreak(tNum){const tNumN=Number(tNum);const displaced=(tables[tNumN]||[]).map(p=>({id:p.id,name:p.name,tableNum:p.tableNum,seatNum:p.seatNum,country:p.country||null}));if(displaced.length===0){if(confirm('Table '+tNumN+' is empty. Close it?')){onCloseConfirm([],tNumN);setBreakMode(null);}return;}const spt=tournament.seatsPerTable||9;const lk=tournament.seatLocks||{};const result=computeBreakAssignments({closingTable:tNumN,players:activePlayers,tableNumbers:allTableNums,seatsPerTable:spt,seatLocks:lk});if(!result.ok){alert(breakRefusalText(tNumN,result)+'.');return;}setBreakMode({stage:'preview',closingTable:tNumN,assignments:result.assignments,displaced});}
  function confirmBreak(){if(!breakMode||breakMode.stage!=='preview')return;const assList=breakMode.assignments.map(a=>({playerId:a.playerId,tableNum:a.tableNum,seatNum:a.seatNum}));const plan=planBreak(tournament,breakMode.closingTable,assList);if(!plan.ok){alert(plan.gone?'Table '+breakMode.closingTable+' is already closed.':breakRefusalText(breakMode.closingTable,plan)+'.');setBreakMode(null);return;}if(plan.reassigned){alert('Seats changed since this preview. Check the new seats, then confirm again.');const meta={};breakMode.displaced.concat(activePlayers).forEach(p=>{meta[p.id]=p;});setBreakMode({...breakMode,assignments:plan.assignments.map(a=>{const m=meta[a.playerId]||{};return{...a,name:m.name,country:m.country||null,fromTable:breakMode.closingTable,fromSeat:m.seatNum};})});return;}onCloseConfirm(plan.assignments,breakMode.closingTable);setBreakMode({...breakMode,stage:'done'});}

  return(
    <div style={{flex:1,display:'flex',flexDirection:'column',overflow:'hidden'}}>
      <div className="view-head">
        <div>
          <div className="view-title">Tables</div>
          <div className="view-sub">{`Tables ${formatTableRanges(allTableNums)} · ${Object.keys(tables).length} in use · ${activePlayers.length} seated`}{unseated.length>0?` · ${unseated.length} unseated`:''}</div>
        </div>
        <div style={{display:'flex',gap:8,alignItems:'center',flexWrap:'wrap'}}>
          {selectedPlayer&&(
            <div style={{fontSize:12,color:'#c8973a',padding:'5px 12px',background:'#1a1004',border:'1px solid #2a1c06',borderRadius:5}}>
              {unseatAsk?<span>Unseat {unseatAsk.name} (T{unseatAsk.tableNum} S{unseatAsk.seatNum})? They go to Awaiting seats.<button style={{marginLeft:8,background:'#3a2a06',border:'1px solid #c8973a',borderRadius:4,color:'#c8973a',cursor:'pointer',fontSize:12,padding:'1px 8px'}} onClick={confirmUnseat}>Unseat</button></span>:<span>{selectedPlayer.isAssign?'Assigning':'Moving'}: <strong>{selectedPlayer.name}{pf(selectedPlayer)}</strong>{!selectedPlayer.isAssign&&<button style={{marginLeft:8,background:'none',border:'1px solid #c8973a',borderRadius:4,color:'#c8973a',cursor:'pointer',fontSize:12,padding:'1px 8px'}} onClick={askUnseat}>Unseat</button>}</span>}
              <button style={{marginLeft:8,background:'none',border:'none',color:'#8a4040',cursor:'pointer',fontSize:12}} onClick={()=>{setSelectedPlayer(null);setUnseatAsk(null);}}>✕</button>
            </div>
          )}
          <button className="btn-sec" onClick={onBalance}>Auto-balance</button>
          {isMultiDay&&!closeMode&&<button className="btn-sec" style={{borderColor:'#5a8ac8',color:'#5a8ac8'}} onClick={()=>{const plan=planRedrawSeats(tournament);if(confirm('Randomly redraw ALL player seats? This cannot be undone.'+(plan.held?'\nHeld players ('+plan.held+') stay awaiting.':'')+(plan.unplaced?'\nNot enough open seats: '+plan.unplaced+' will be left awaiting.':'')))onRedraw();}}>⇄ Redraw seats</button>}
          {!closeMode&&onRedrawFinal&&<button className="btn-sec" style={{borderColor:'#c8973a',color:'#c8973a'}} onClick={onRedrawFinal} title="Consolidate everyone still playing onto a single random-drawn final table.">🏆 Redraw final table</button>}
          {!closeMode&&<button className="btn-sec" style={{borderColor:chipMode?'#3dba6f':'#2a5a32',color:chipMode?'#3dba6f':'#527a5c',background:chipMode?'#0d1a0f':'transparent'}} onClick={()=>setChipMode(!chipMode)}>📊 Chip counts</button>}
          {!closeMode&&<button className="btn-sec" style={{borderColor:'#2a5a32',color:'#527a5c'}} onClick={onExportSeating}>↓ Export seating</button>}
          <div style={{position:'relative',marginLeft:'auto'}}>
            <input type="text" placeholder="🔍 Find player..." value={searchQ} onChange={e=>setSearchQ(e.target.value)}
              style={{width:160,padding:'6px 10px',background:'#060e09',border:'1px solid #1a2e22',borderRadius:6,color:'#b2d4ba',fontSize:12,outline:'none'}}/>
            {searchMatch.length>0&&searchQ&&(
              <div style={{position:'absolute',top:'100%',right:0,marginTop:4,background:'#0b1610',border:'1px solid #1a2e22',borderRadius:8,padding:4,zIndex:20,minWidth:220,maxHeight:200,overflowY:'auto',boxShadow:'0 8px 24px rgba(0,0,0,.5)'}}>
                {searchMatch.map(p=>(
                  <div key={p.id} style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'6px 10px',borderRadius:4,cursor:'default',fontSize:12}}
                    onMouseEnter={e=>e.currentTarget.style.background='#112016'} onMouseLeave={e=>e.currentTarget.style.background='transparent'}>
                    <span style={{color:'#e4f0e8',fontWeight:500}}>{p.name}{pf(p)}</span>
                    <span style={{color:'#3dba6f',fontWeight:600,fontSize:13}}>T{p.tableNum} S{p.seatNum}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
          {!closeMode&&!breakMode&&<button className="btn-primary" style={{padding:'6px 14px',fontSize:12}} onClick={()=>{if(maxTables>=15){alert('Cannot open — 15 table cap reached.');return;}setOpenMode(true);}}>+ Open table</button>}
          {!closeMode&&!breakMode&&<button className="btn-sec" style={{padding:'6px 14px',fontSize:12,borderColor:'#c87a40',color:'#c87a40'}} onClick={startBreakTable}>✂ Break table</button>}
          {!closeMode&&!breakMode&&<button className="btn-sec" style={{padding:'6px 14px',fontSize:12,borderColor:'#3a2020',color:'#c87a40'}} onClick={startCloseTable}>− Close table</button>}
          {closeMode&&<button className="btn-sec" style={{borderColor:'#3a2020',color:'#8a4040'}} onClick={()=>setCloseMode(null)}>Cancel</button>}
          {closeMode&&!closeMode.choosingTable&&<button className="btn-primary" style={{padding:'6px 14px',fontSize:12}} onClick={confirmClose}>✓ Confirm close</button>}
          {breakMode&&breakMode.stage==='pick'&&<button className="btn-sec" style={{borderColor:'#3a2020',color:'#8a4040'}} onClick={()=>setBreakMode(null)}>Cancel</button>}
        </div>
      </div>

      {/* Close table panel */}
      {closeMode&&(
        <div style={{background:'#0f0c04',border:'1px solid #2a1c06',borderRadius:8,margin:'8px 16px',padding:16}}>
          {closeMode.choosingTable?(
            <>
              <div style={{fontSize:12,color:'#c8973a',fontWeight:700,marginBottom:12}}>Select table to close:</div>
              <div style={{display:'flex',flexWrap:'wrap',gap:8}}>
                {allTableNums.map(tNum=>(
                  <button key={tNum} style={{padding:'8px 16px',background:'#0b1610',border:'1px solid #1a2e22',borderRadius:6,color:'#b2d4ba',fontSize:13,cursor:'pointer'}}
                    onClick={()=>selectTableToClose(tNum)}>
                    Table {tNum} · {(tables[tNum]||[]).length} players
                  </button>
                ))}
              </div>
            </>
          ):(
            <>
              <div style={{fontSize:12,color:'#c8973a',fontWeight:700,marginBottom:12}}>
                Closing Table {closeMode.closingTable} — assign {closeMode.displaced.length} player{closeMode.displaced.length!==1?'s':''} to new seats
              </div>
              {closeMode.displaced.length===0&&<div style={{fontSize:12,color:'#3dba6f'}}>Table is empty — safe to close.</div>}
              {closeMode.displaced.map(p=>{
                const a=closeMode.assignments[p.id]||{tableNum:'',seatNum:''};
                const availSeats=a.tableNum?getAvailableSeats(a.tableNum):[];
                return(
                  <div key={p.id} style={{display:'flex',alignItems:'center',gap:10,marginBottom:8,padding:'8px 10px',background:'#0b1610',borderRadius:6}}>
                    <span style={{flex:1,fontSize:13,color:'#e8d8a0',fontWeight:500}}>{p.name}{pf(p)}</span>
                    <select style={{padding:'5px 8px',background:'#060e09',border:'1px solid #2a1c06',borderRadius:4,color:'#b2d4ba',fontSize:12,outline:'none'}}
                      value={a.tableNum||''} onChange={e=>setAssignment(p.id,'tableNum',e.target.value)}>
                      <option value=''>— Table —</option>
                      {allTableNums.filter(t=>t!==closeMode.closingTable).map(t=>(
                        <option key={t} value={t}>Table {t} ({(tables[t]||[]).length}/{tournament.seatsPerTable})</option>
                      ))}
                    </select>
                    <select style={{padding:'5px 8px',background:'#060e09',border:'1px solid #2a1c06',borderRadius:4,color:'#b2d4ba',fontSize:12,outline:'none'}}
                      value={a.seatNum||''} onChange={e=>setAssignment(p.id,'seatNum',e.target.value)} disabled={!a.tableNum}>
                      <option value=''>— Seat —</option>
                      {availSeats.map(s=><option key={s} value={s}>Seat {s}</option>)}
                    </select>
                  </div>
                );
              })}
            </>
          )}
        </div>
      )}

      {breakMode&&breakMode.stage==='pick'&&(<div style={{background:'#0f0c04',border:'1px solid #c87a40',borderRadius:8,margin:'8px 16px',padding:16}}><div style={{fontSize:12,color:'#c87a40',fontWeight:700,marginBottom:12}}>✂ Select table to break:</div><div style={{display:'flex',flexWrap:'wrap',gap:8}}>{allTableNums.map(tNum=>(<button key={tNum} style={{padding:'8px 16px',background:'#0b1610',border:'1px solid #1a2e22',borderRadius:6,color:'#b2d4ba',fontSize:13,cursor:'pointer'}} onClick={()=>selectTableToBreak(tNum)}>Table {tNum} · {(tables[tNum]||[]).length} players</button>))}</div></div>)}

      {openMode&&(<div style={{background:'#0a140c',border:'1px solid #3dba6f',borderRadius:8,margin:'8px 16px',padding:16}}>
        <div style={{fontSize:12,color:'#3dba6f',fontWeight:700,marginBottom:12}}>+ Select a table number to open:</div>
        <div style={{display:'flex',flexWrap:'wrap',gap:8}}>
          {Array.from({length:15},(_,i)=>i+1).map(n=>{
            const _tkn=(takenElsewhere||{})[n];const open=allTableNums.includes(n)||_tkn!=null;
            return <button key={n} disabled={open} onClick={()=>{onOpen(n);setOpenMode(false);}}
              style={{padding:'8px 16px',borderRadius:6,fontSize:13,fontWeight:700,cursor:open?'default':'pointer',
                background:open?'#0b1610':'#1a3a22',border:'1px solid '+(open?'#152018':'#3dba6f'),color:open?'#3a5a42':'#3dba6f'}}>
              {n}{_tkn!=null?' · '+_tkn:(open?' · open':'')}
            </button>;
          })}
        </div>
        <div style={{marginTop:12}}><button className="btn-sec" style={{borderColor:'#3a2020',color:'#8a4040'}} onClick={()=>setOpenMode(false)}>Cancel</button></div>
      </div>)}

      {breakMode&&(breakMode.stage==='preview'||breakMode.stage==='done')&&(<div style={{position:'fixed',top:0,left:0,right:0,bottom:0,background:'rgba(0,0,0,0.85)',display:'flex',alignItems:'center',justifyContent:'center',zIndex:9999}}><div style={{background:'#0d1a12',border:'1px solid '+(breakMode.stage==='done'?'#3dba6f':'#c87a40'),borderRadius:12,padding:24,maxWidth:600,width:'90%',maxHeight:'80vh',overflowY:'auto'}}>
        <div style={{fontSize:18,fontWeight:700,color:breakMode.stage==='done'?'#3dba6f':'#c87a40',marginBottom:4}}>{breakMode.stage==='done'?'✓ Table '+breakMode.closingTable+' Broken':'✂ Break Table '+breakMode.closingTable+'?'}</div>
        <div style={{fontSize:12,color:'#7aaa82',marginBottom:16}}>{breakMode.assignments.length} player{breakMode.assignments.length!==1?'s':''} {breakMode.stage==='done'?'reassigned':'to be reassigned'}</div>
        <table style={{width:'100%',borderCollapse:'collapse',fontSize:13,marginBottom:16}}><thead><tr><th style={{fontSize:9,letterSpacing:1,textTransform:'uppercase',color:'#7aaa82',padding:'6px 10px',borderBottom:'1px solid #152018',textAlign:'left'}}>Player</th><th style={{fontSize:9,letterSpacing:1,textTransform:'uppercase',color:'#c85a5a',padding:'6px 10px',borderBottom:'1px solid #152018',textAlign:'center'}}>From</th><th style={{fontSize:9,letterSpacing:1,textTransform:'uppercase',color:'#7aaa82',padding:'6px 10px',borderBottom:'1px solid #152018',textAlign:'center'}}></th><th style={{fontSize:9,letterSpacing:1,textTransform:'uppercase',color:'#3dba6f',padding:'6px 10px',borderBottom:'1px solid #152018',textAlign:'center'}}>To</th></tr></thead><tbody>
          {breakMode.assignments.map((a,i)=>(<tr key={i} style={{borderBottom:'1px solid #0a1412'}}><td style={{padding:'8px 10px',color:'#e8d8a0',fontWeight:500}}>{a.name}{a.country?' '+countryFlag(a.country):''}</td><td style={{padding:'8px 10px',textAlign:'center',color:'#c85a5a',fontFamily:"'Rajdhani',sans-serif",fontSize:15,fontWeight:600}}>T{a.fromTable} S{a.fromSeat}</td><td style={{padding:'8px 10px',textAlign:'center',color:'#527a5c',fontSize:14}}>→</td><td style={{padding:'8px 10px',textAlign:'center',color:'#3dba6f',fontFamily:"'Rajdhani',sans-serif",fontSize:15,fontWeight:700}}>T{a.tableNum} S{a.seatNum}</td></tr>))}
        </tbody></table>
        <div style={{display:'flex',gap:8,justifyContent:'flex-end'}}>{breakMode.stage==='preview'&&<><button onClick={()=>setBreakMode(null)} style={{padding:'8px 18px',background:'none',border:'1px solid #3a2020',color:'#8a4040',borderRadius:6,cursor:'pointer',fontSize:13}}>Cancel</button><button onClick={confirmBreak} style={{padding:'8px 18px',background:'#1a3a22',border:'1px solid #3dba6f',color:'#3dba6f',borderRadius:6,cursor:'pointer',fontSize:13,fontWeight:700}}>✓ Confirm break</button></>}{breakMode.stage==='done'&&<button onClick={()=>setBreakMode(null)} style={{padding:'8px 18px',background:'#1a3a22',border:'1px solid #3dba6f',color:'#3dba6f',borderRadius:6,cursor:'pointer',fontSize:13,fontWeight:700}}>Done</button>}</div>
      </div></div>)}

      {/* Chip count entry panel */}
      {chipMode&&(
        <div style={{flex:1,overflow:'auto',padding:'8px 16px'}}>
          <div style={{background:'#0b1610',border:'1px solid #1a2e22',borderRadius:10,overflow:'hidden'}}>
            <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',padding:'10px 16px',borderBottom:'1px solid #1a2e22'}}>
              <div>
                <div style={{fontSize:13,color:'#b2d4ba',fontWeight:600}}>End-of-flight chip counts</div>
                <div style={{fontSize:11,color:'#3a5a42',marginTop:2}}>Enter each survivor's stack · {activePlayers.filter(p=>p.chipCount>0).length}/{activePlayers.length} entered · Total: {fmt.chips(activePlayers.reduce((s,p)=>s+(p.chipCount||0),0))}</div>
              </div>
            </div>
            <div style={{maxHeight:'calc(100vh - 260px)',overflowY:'auto'}}>
              <table style={{width:'100%',borderCollapse:'collapse',fontSize:13}}>
                <thead>
                  <tr style={{borderBottom:'1px solid #1a2e22',position:'sticky',top:0,background:'#0b1610',zIndex:1}}>
                    <th style={{padding:'8px 12px',textAlign:'left',color:'#7aaa82',fontSize:10,letterSpacing:1.5,textTransform:'uppercase',fontWeight:600}}>Table</th>
                    <th style={{padding:'8px 8px',textAlign:'left',color:'#7aaa82',fontSize:10,letterSpacing:1.5,textTransform:'uppercase',fontWeight:600}}>Seat</th>
                    <th style={{padding:'8px 8px',textAlign:'left',color:'#7aaa82',fontSize:10,letterSpacing:1.5,textTransform:'uppercase',fontWeight:600,flex:1}}>Player</th>
                    <th style={{padding:'8px 16px',textAlign:'right',color:'#7aaa82',fontSize:10,letterSpacing:1.5,textTransform:'uppercase',fontWeight:600}}>Chip count</th>
                  </tr>
                </thead>
                <tbody>
                  {[...activePlayers].sort((a,b)=>(a.tableNum||0)-(b.tableNum||0)||(a.seatNum||0)-(b.seatNum||0)).map(p=>{
                    const hasCount=p.chipCount>0;
                    return(
                      <tr key={p.id} style={{borderBottom:'1px solid #0e1a12'}}>
                        <td style={{padding:'7px 12px',color:'#3a5a42'}}>{p.tableNum||'—'}</td>
                        <td style={{padding:'7px 8px',color:'#3a5a42'}}>{p.seatNum||'—'}</td>
                        <td style={{padding:'7px 8px',color:hasCount?'#7aaa82':'#b2d4ba',fontWeight:500}}>{p.name}{pf(p)}</td>
                        <td style={{padding:'4px 12px',textAlign:'right'}}>
                          <input key={p.id+':'+(p.chipCount||0)} type="number" defaultValue={p.chipCount||''} placeholder="—"
                            onBlur={e=>onUpdateChipCount(p.id,e.target.value)}
                            onKeyDown={e=>{if(e.key==='Enter'){e.target.blur();}}}
                            style={{width:100,padding:'5px 8px',background:hasCount?'#0d1a0f':'#060e09',border:'1px solid '+(hasCount?'#2a5a32':'#1a2e22'),borderRadius:4,color:hasCount?'#3dba6f':'#b2d4ba',fontSize:14,textAlign:'right',outline:'none',fontWeight:600}}/>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {!chipMode&&<div className="tables-view">
        <div className="tables-grid">
          {allTableNums.map(tNum=>{
            const seated=tables[tNum]||[];
            const isClosing=closeMode&&tNum===closeMode.closingTable;
            return(
              <div key={tNum} className="table-card" style={{opacity:isClosing?.5:1,borderColor:isClosing?'#c85a5a':''}}>
                <div className="table-num">Table {tNum}<span className="table-count">{seated.length}/{tournament.seatsPerTable}</span>{isClosing&&<span style={{fontSize:9,color:'#c85a5a',marginLeft:4}}>CLOSING</span>}</div>
                {Array.from({length:tournament.seatsPerTable},(_,i)=>i+1).map(seat=>{
                  const p=seated.find(x=>x.seatNum===seat);
                  const isSel=selectedPlayer&&p&&p.id===selectedPlayer.id;
                  const lk=locks[tNum+'-'+seat];
                  const lkInfo=lockLabel(lk);
                  const lockBtn=<button style={{background:'none',border:'1px solid '+(lkInfo?lkInfo.color:'#1a2e22'),borderRadius:3,color:lkInfo?lkInfo.color:'#1a2e22',cursor:'pointer',fontSize:9,padding:'1px 4px',lineHeight:'14px',fontWeight:700,minWidth:18}} title='Click to cycle lock' onClick={e=>cycleLock(tNum,seat,e)}>{lkInfo?lkInfo.text:'·'}</button>;
                  if(p){return(
                    <div key={seat} className="seat-row" style={{cursor:'pointer',background:isSel?'#1a1004':'',borderLeft:isSel?'2px solid #c8973a':'2px solid transparent'}} onClick={()=>handleSeatClick(p)}>
                      <span className="seat-n">{seat}</span>
                      <span className="seat-name" style={{color:isSel?'#c8973a':'',flex:1}}>{p.name}{pf(p)}</span>
                      {lockBtn}
                      {!selectedPlayer&&!closeMode&&onRemove&&<button style={{background:'none',border:'none',color:'#3a2020',cursor:'pointer',fontSize:11,padding:'0 3px'}} onClick={e=>{e.stopPropagation();if(confirm(`Remove ${p.name}?`))onRemove(p.id);}}>✕</button>}
                    </div>
                  );}else{
                    const isTarget=!!selectedPlayer&&!isSel;
                    const isBlocked=isTarget&&(lk==='move'||lk==='all');
                    return(
                      <div key={seat} className="seat-row" style={{cursor:isTarget&&!isBlocked?'pointer':'default',background:isTarget&&!isBlocked?'#0b1a0c':'',borderLeft:'2px solid transparent',opacity:isBlocked?.4:1}} onClick={()=>!isBlocked&&handleEmptySeatClick(tNum,seat)}>
                        <span className="seat-n">{seat}</span>
                        <span className="seat-empty" style={{color:isTarget&&!isBlocked?'#2a5a32':'',flex:1}}>{isBlocked?'locked':isTarget?'← move here':'empty'}</span>
                        {lockBtn}
                      </div>
                    );
                  }
                })}
              </div>
            );
          })}
        </div>
        {unseated.length>0&&(
          <div style={{marginTop:16,padding:'12px',background:'#0b1610',border:'1px solid #1a2e22',borderRadius:7}}>
            <div style={{fontSize:10,letterSpacing:2,textTransform:'uppercase',color:'#c8973a',marginBottom:7}}>Unseated ({unseated.length})</div>
            <SeatAllBar tournament={tournament} count={unseated.length} onSeatAll={onSeatAll}/>
            {unseated.map(p=>(<div key={p.id} style={{display:'flex',alignItems:'center',gap:10,fontSize:12,color:'#b2d4ba',padding:'3px 0'}}>
              <span>{p.name}{pf(p)}</span><span style={{fontSize:11,color:'#8a7a4a'}}>{awaitingNote(p,Date.now())}</span>
              {waitAsk===p.id
                ?<span style={{display:'flex',gap:6,marginLeft:'auto'}}><button className="uq-btn" onClick={()=>autoSeatWaiting(p)}>Auto seat</button><button className="uq-btn" onClick={()=>{setSelectedPlayer({id:p.id,name:p.name,isAssign:true});setWaitAsk(null);setUnseatAsk(null);}}>Choose seat</button><button className="uq-btn" onClick={()=>setWaitAsk(null)}>Cancel</button></span>
                :<button className="uq-btn" style={{marginLeft:'auto'}} onClick={()=>setWaitAsk(p.id)}>Assign seat</button>}
            </div>))}
          </div>
        )}
      </div>}
    </div>
  );
}
/* Desk "Seat all awaiting": shown from 2 awaiting players, confirms inline. */
function SeatAllBar({tournament,count,onSeatAll}) {
  const [ask,setAsk]=useState(false);
  if(count<2) return null;
  const free=ask?freeSeatCount(tournament):0;
  return(<div style={{display:'flex',alignItems:'center',gap:10,flexWrap:'wrap',padding:'6px 0 8px',margin:'0 2px',fontSize:12,color:'#c8973a'}}>
    {!ask?<button className="uq-btn" style={{marginLeft:12}} onClick={()=>setAsk(true)}>Seat all awaiting</button>:<>
      <span style={{marginLeft:12}}>Seat {count} awaiting players across the open tables?{free<count?` Only ${free} free seats — ${count-free} will stay awaiting. Open a table first?`:''}</span>
      <button className="uq-btn" onClick={()=>{onSeatAll();setAsk(false);}}>Confirm</button>
      <button className="uq-btn" onClick={()=>setAsk(false)}>Cancel</button>
    </>}
  </div>);
}
/* ==== ACTIVITY LOG ==== */
function LogView({activityLog}) {
  const [filter,setFilter]=useState('all');
  const types={all:'All',bust:'Busts',move:'Moves',clock:'Clock',table:'Tables',register:'Register',payout:'Payouts'};
  const filtered=filter==='all'?activityLog:activityLog.filter(e=>e.type===filter);
  const sorted=[...filtered].reverse();
  return(
    <div style={{flex:1,overflow:'hidden',display:'flex',flexDirection:'column'}}>
      <div className="view-header">
        <div>
          <div className="view-title">Activity Log</div>
          <div className="view-sub">{activityLog.length} events recorded</div>
        </div>
        <div style={{display:'flex',gap:4}}>
          {Object.entries(types).map(([k,v])=>(
            <button key={k} style={{padding:'5px 10px',fontSize:11,fontWeight:filter===k?600:400,
              background:filter===k?'#112016':'transparent',border:'1px solid '+(filter===k?'#3dba6f':'#1a2e22'),
              borderRadius:5,color:filter===k?'#3dba6f':'#7aaa82',cursor:'pointer'}} onClick={()=>setFilter(k)}>{v}</button>
          ))}
        </div>
      </div>
      <div style={{flex:1,overflowY:'auto',padding:'0 22px 18px'}}>
        {sorted.length===0&&<div style={{padding:40,textAlign:'center',color:'#3a5a42'}}>No events yet</div>}
        {sorted.map((e,i)=>(
          <div key={i} style={{display:'flex',gap:12,alignItems:'flex-start',padding:'8px 0',borderBottom:'1px solid #0e1a12',fontSize:13}}>
            <span style={{color:'#3a5a42',fontSize:11,whiteSpace:'nowrap',minWidth:70,flexShrink:0}}>{new Date(e.ts).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'})}</span>
            <span style={{padding:'1px 8px',borderRadius:3,fontSize:10,fontWeight:600,letterSpacing:.5,textTransform:'uppercase',flexShrink:0,
              background:e.type==='bust'?'#1a0808':e.type==='move'?'#0a1018':e.type==='clock'?'#18180a':e.type==='table'?'#0a1810':'#101810',
              color:e.type==='bust'?'#c06060':e.type==='move'?'#6080c0':e.type==='clock'?'#c0a040':e.type==='table'?'#40a060':'#7aaa82',
              border:'1px solid '+(e.type==='bust'?'#2a1515':e.type==='move'?'#15152a':e.type==='clock'?'#2a2a15':e.type==='table'?'#152a18':'#1a2e22')
            }}>{e.type}</span>
            <span style={{color:'#b2d4ba'}}>{e.detail}</span>
          </div>
        ))}
      </div>
    </div>
  );
}
