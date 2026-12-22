/**
 * SPC Floor Server - pure Node.js built-ins
 */
const http = require('http');
const url = require('url');
const fs = require('fs');
const path = require('path');

let httpServer = null;
var liveEvents = {};   // eventId -> { clock, tournament }
var membersList = null; // global, not per event

/* Live LAN addresses, read at call time so a network switch is picked up without restarting the app.
   Labels come from macOS hardware ports (en0 -> Wi-Fi, en5 -> USB LAN) when available. */
var _portLabels = { at: 0, map: {} };
function portLabels() {
  if (Date.now() - _portLabels.at < 60000) return _portLabels.map;
  var map = {};
  try {
    var out = require('child_process').execFileSync('networksetup', ['-listallhardwareports'], { timeout: 1500, encoding: 'utf8' });
    var cur = null;
    out.split('\n').forEach(function(l) {
      var m = /^Hardware Port: (.*)$/.exec(l); if (m) cur = m[1];
      var d = /^Device: (\S+)/.exec(l); if (d && cur) map[d[1]] = cur;
    });
  } catch (e) {}
  _portLabels = { at: Date.now(), map: map };
  return map;
}
function lanAddrs() {
  var ifs = require('os').networkInterfaces(), labels = portLabels(), out = [];
  Object.keys(ifs).forEach(function(name) {
    (ifs[name] || []).forEach(function(a) {
      if (a.family !== 'IPv4' || a.internal) return;
      out.push({ iface: name, label: labels[name] || name, ip: a.address, linkLocal: /^169\.254\./.test(a.address) });
    });
  });
  out.sort(function(a, b) { return (a.linkLocal ? 1 : 0) - (b.linkLocal ? 1 : 0); });
  return out;
}
function tablesElsewhere(exceptId) {
  var out = {};
  Object.keys(liveEvents).forEach(function(id) {
    if (id === exceptId) return;
    var t = liveEvents[id].tournament; if (!t) return;
    var nm = t.eventShort || t.eventName || 'another event';
    (t.tableMap || []).forEach(function(tb) { if (out[tb.num] == null) out[tb.num] = nm; });
  });
  return out;
}
function hasEvent(id) { return typeof id === 'string' && id !== '' && Object.prototype.hasOwnProperty.call(liveEvents, id); }
function sendJson(res, code, obj) { res.writeHead(code, {'Content-Type': 'application/json'}); res.end(JSON.stringify(obj)); }
function eventSlot(id) {
  if (!hasEvent(id)) liveEvents[id] = { clock: null, tournament: null };
  return liveEvents[id];
}
let floorActionCallback = null;

// computeBreakAssignments lives in js/02_utils.js so the desktop app and this
// floor server share one definition. It's read from disk (rather than
// duplicated here) so both consumers always run the identical source.
const SHARED_JS = (function() {
  try {
    var src = fs.readFileSync(path.join(__dirname, 'js', '02_utils.js'), 'utf8');
    var startMarker = '// ---SHARED:computeBreakAssignments:START---';
    var endMarker = '// ---SHARED:computeBreakAssignments:END---';
    var si = src.indexOf(startMarker);
    var ei = src.indexOf(endMarker);
    if (si === -1 || ei === -1) return '';
    return src.substring(si, ei + endMarker.length);
  } catch (e) {
    return '';
  }
})();

// Registration rules (regWindow / checkRegistration) are shared with the desk the same way: read from js/02_utils.js.
// If they cannot be loaded the guard is skipped (the desk still rejects duplicates) and the problem is logged loudly.
const REG = (function() {
  try {
    var src = fs.readFileSync(path.join(__dirname, 'js', '02_utils.js'), 'utf8');
    var si = src.indexOf('// ---SHARED:regWindow:START---');
    var ei = src.indexOf('// ---SHARED:regWindow:END---');
    if (si === -1 || ei === -1) throw new Error('regWindow block not found');
    return new Function(src.substring(si, ei) + '\nreturn {regWindow: regWindow, lateRegEndsAtOf: lateRegEndsAtOf, checkRegistration: checkRegistration};')();
  } catch (e) {
    console.error('REGISTRATION GUARD DISABLED: ' + e.message);
    return null;
  }
})();

// Venue screens pinned by the desk (sent as {_screens}): which live event(s) each screen shows. The desk resends at startup.
var screens = { main: { layout: 'logo', events: [] }, side: { layout: 'logo', events: [] } };
function cleanScreens(v) {
  var out = { main: { layout: 'logo', events: [] }, side: { layout: 'logo', events: [] } };
  ['main', 'side'].forEach(function(k) {
    var x = v && v[k]; if (!x) return;
    out[k].layout = (x.layout === 'single' || x.layout === 'split') ? x.layout : 'logo';
    out[k].events = Array.isArray(x.events) ? x.events.slice(0, 2).map(function(i) { return typeof i === 'string' ? i : ''; }) : [];
  });
  return out;
}

// Assets for the served display page, read from the files the desk already ships: the two logos (data URIs in
// js/01_constants.js) and the full-screen clock CSS (styles.css), so a display looks like the desk's full-screen clock.
const DISPLAY_ASSETS = (function() {
  var out = { spc: null, n8: null, css: '' };
  try {
    var c = fs.readFileSync(path.join(__dirname, 'js', '01_constants.js'), 'utf8');
    var grab = function(n) { var m = c.match(new RegExp('const ' + n + "\\s*=\\s*'data:image/png;base64,([^']+)'")); return m ? Buffer.from(m[1], 'base64') : null; };
    out.spc = grab('SPC_LOGO'); out.n8 = grab('N8_LOGO');
  } catch (e) { console.error('display logos not loaded: ' + e.message); }
  try {
    var css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
    var rules = css.match(/[^{}]+\{[^{}]*\}/g) || [];
    out.css = rules.filter(function(r) { return /^\s*(\.clock-fs|\.fs-name|\.fs-level|\.fs-note|\.fs-clock|\.fs-blinds|\.fs-blind|\.fs-next|\.fs-stats|\.fs-stat)/.test(r); }).join('\n');
  } catch (e) { console.error('display css not loaded: ' + e.message); }
  return out;
})();
var FONT_DIR = fs.existsSync(path.join(__dirname, 'fonts')) ? path.join(__dirname, 'fonts') : path.join(__dirname, 'src', 'fonts');

var pendingRegs = {};   // eventId -> [{name, isReentry, ts}]: registrations accepted a moment ago, not yet in the desk's broadcast
var PENDING_TTL = 3000;
function hm(ms) { var d = new Date(ms); return (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes(); }
function pendingFor(id, now) {
  var list = (pendingRegs[id] || []).filter(function(p) { return now - p.ts < PENDING_TTL; });
  pendingRegs[id] = list;
  return list;
}
function regSummary(t, now) {
  if (!REG || !t || !t.reg) return null;
  var w = REG.regWindow(t.reg, t.lateRegEndsAt, now);
  w.lateRegLevel = t.reg.lateRegLevel; w.graceMins = t.reg.graceMins; w.status = t.reg.status; w.lateRegEndsAt = (typeof t.lateRegEndsAt === 'number') ? t.lateRegEndsAt : null;
  return w;
}

const CLOSE_TABLE_JS = `
var closeTableMode=null;
function breakInput(tm,tbl){
  var players=[];
  for(var i=0;i<tm.length;i++)for(var j=0;j<tm[i].players.length;j++){var q=tm[i].players[j];players.push({id:q.id,name:q.name,country:q.country,tableNum:tm[i].num,seatNum:q.seatNum});}
  return{closingTable:modalTable,players:players,tableNumbers:tm.map(function(x){return x.num;}),seatsPerTable:tbl.capacity,seatLocks:lastState.tournament.seatLocks||{}};
}
function startCloseTable(){
  if(!lastState||!lastState.tournament||!modalTable)return;
  var tm=lastState.tournament.tableMap||[];
  var tbl=null;
  for(var i=0;i<tm.length;i++)if(tm[i].num===modalTable){tbl=tm[i];break;}
  if(!tbl)return;
  var displaced=tbl.players||[];
  var chk=computeBreakAssignments(breakInput(tm,tbl));
  if(!chk.ok){showBreakRefused(modalTable,chk);return;}
  var assignments={};
  displaced.forEach(function(p){assignments[p.id]={tableNum:"",seatNum:""};});
  closeTableMode={closingTable:modalTable,displaced:displaced,assignments:assignments};
  document.getElementById("modal-title").textContent="Closing T"+modalTable;
  var ctb=document.getElementById("ct-btn");if(ctb)ctb.style.display="none";
  renderCloseTableContent();
}
function cancelCloseTable(){
  closeTableMode=null;
  document.getElementById("modal-title").textContent="Table "+modalTable;
  var ctb=document.getElementById("ct-btn");if(ctb)ctb.style.display="block";
  renderModalContent();
}
function setCTA(pid,field,val){
  if(!closeTableMode)return;
  var a=closeTableMode.assignments[pid]||{tableNum:"",seatNum:""};
  if(field==="tableNum"){
    closeTableMode.assignments[pid]={tableNum:val,seatNum:""};
    updateSeatDropdown(pid);
  } else {
    closeTableMode.assignments[pid]={tableNum:a.tableNum,seatNum:val};
  }
}
function updateSeatDropdown(pid){
  var el=document.getElementById("ct-seat-"+pid);
  if(!el)return;
  var a=closeTableMode.assignments[pid]||{tableNum:"",seatNum:""};
  var seats=a.tableNum?getEmptySeats(parseInt(a.tableNum)):[];
  var h="<option value=''>-- Seat --</option>";
  for(var k=0;k<seats.length;k++)h+="<option value='"+seats[k]+"'>Seat "+seats[k]+"</option>";
  el.innerHTML=h;
  el.disabled=!a.tableNum;
}
function getEmptySeats(targetTableNum){
  if(!lastState||!lastState.tournament||!targetTableNum||!closeTableMode)return[];
  var tm=lastState.tournament.tableMap||[];
  var tbl=null;
  for(var i=0;i<tm.length;i++)if(tm[i].num===targetTableNum){tbl=tm[i];break;}
  if(!tbl)return[];
  var cap=tbl.capacity||9;
  var occupied=new Set();
  for(var i=0;i<tbl.players.length;i++){
    var isDisplaced=false;
    for(var j=0;j<closeTableMode.displaced.length;j++)if(closeTableMode.displaced[j].id===tbl.players[i].id)isDisplaced=true;
    if(!isDisplaced)occupied.add(tbl.players[i].seatNum);
  }
  var assigned=new Set();
  var keys=Object.keys(closeTableMode.assignments);
  for(var i=0;i<keys.length;i++){
    var aa=closeTableMode.assignments[keys[i]];
    if(aa.tableNum===String(targetTableNum)&&aa.seatNum)assigned.add(parseInt(aa.seatNum));
  }
  var seats=[];
  var lks=lastState.tournament.seatLocks||{};
  for(var s=1;s<=cap;s++){var lk=lks[targetTableNum+"-"+s];if(!occupied.has(s)&&!assigned.has(s)&&lk!=="move"&&lk!=="all")seats.push(s);}
  return seats;
}
function confirmCloseTable(){
  if(!closeTableMode)return;
  var d=closeTableMode.displaced;
  for(var i=0;i<d.length;i++){
    var a=closeTableMode.assignments[d[i].id];
    if(!a||!a.tableNum||!a.seatNum){alert("Assign table and seat for "+d[i].name+".");return;}
  }
  var assignments=d.map(function(p){
    var a=closeTableMode.assignments[p.id];
    return{playerId:p.id,tableNum:parseInt(a.tableNum),seatNum:parseInt(a.seatNum)};
  });
  if(closeTableMode.sending)return;
  var mode=closeTableMode;mode.sending=true;
  sendTracked({type:"close-table-confirm",closingTable:mode.closingTable,assignments:assignments})
    .then(function(){if(closeTableMode!==mode)return;closeTableMode=null;closeModal();},function(){mode.sending=false;});
}
function renderCloseTableContent(){
  if(!closeTableMode||!lastState||!lastState.tournament)return;
  var tm=lastState.tournament.tableMap||[];
  var otherTables=[];
  for(var i=0;i<tm.length;i++)if(tm[i].num!==closeTableMode.closingTable)otherTables.push(tm[i]);
  var d=closeTableMode.displaced;
  var h="<div>";
  if(d.length===0){
    h+="<div style='font-size:13px;color:#2E7D46;margin-bottom:14px'>Table is empty - safe to close.</div>";
  } else {
    for(var i=0;i<d.length;i++){
      var p=d[i];
      var a=closeTableMode.assignments[p.id]||{tableNum:"",seatNum:""};
      var seats=a.tableNum?getEmptySeats(parseInt(a.tableNum)):[];
      h+="<div style='margin-bottom:10px;padding:12px;background:#F1EFE8;border-radius:8px'>";
      h+="<div style='font-size:14px;color:#2C2C2A;font-weight:600;margin-bottom:8px'>"+p.name+(p.country?" "+countryFlag(p.country):"")+"</div>";
      h+="<div style='display:flex;gap:8px'>";
      h+="<select style='flex:1;padding:10px 6px;min-height:44px;background:#FFFFFF;border:1px solid #D3D1C7;border-radius:6px;color:#2C2C2A;font-size:14px;outline:none;-webkit-appearance:auto' onchange=\\"setCTA('"+p.id+"','tableNum',this.value)\\">";
      h+="<option value=''>-- Table --</option>";
      for(var j=0;j<otherTables.length;j++){
        var t=otherTables[j];
        h+="<option value='"+t.num+"'"+(a.tableNum==String(t.num)?" selected":"")+">T"+t.num+" ("+t.count+"/"+t.capacity+")</option>";
      }
      h+="</select>";
      h+="<select id='ct-seat-"+p.id+"' style='flex:1;padding:10px 6px;min-height:44px;background:#FFFFFF;border:1px solid #D3D1C7;border-radius:6px;color:#2C2C2A;font-size:14px;outline:none;-webkit-appearance:auto' onchange=\\"setCTA('"+p.id+"','seatNum',this.value)\\""+(a.tableNum?"":" disabled")+">";
      h+="<option value=''>-- Seat --</option>";
      for(var k=0;k<seats.length;k++)h+="<option value='"+seats[k]+"'"+(a.seatNum==String(seats[k])?" selected":"")+">Seat "+seats[k]+"</option>";
      h+="</select>";
      h+="</div></div>";
    }
  }
  h+="<div style='display:flex;gap:8px;margin-top:6px'>";
  h+="<button style='flex:1;padding:14px;background:#2E7D46;border:none;border-radius:10px;color:#FFFFFF;font-size:15px;font-weight:700;cursor:pointer' onclick='confirmCloseTable()'>Confirm close</button>";
  h+="<button style='padding:14px 18px;background:#FFFFFF;border:1px solid #A32D2D;border-radius:10px;color:#A32D2D;font-size:15px;font-weight:600;cursor:pointer' onclick='cancelCloseTable()'>Cancel</button>";
  h+="</div></div>";
  document.getElementById("modal-content").innerHTML=h;
}

function lockToggle(t,s,c){
  var types=["none","move","reg","all"];
  var lk=getLock(t,s);
  lockSeat(t,s,lk===types[c]?"none":types[c]);
}
var shotTimer=null;var shotSeconds=30;
function toggleShotClock(){
  if(shotTimer){stopShotClock();return;}
  shotSeconds=30;
  document.getElementById("shot-overlay").style.display="flex";
  document.getElementById("shot-display").textContent=shotSeconds;
  document.getElementById("shot-btn").className="shot-btn active";
  document.getElementById("shot-btn").textContent=shotSeconds;
  shotTimer=setInterval(function(){
    shotSeconds--;
    document.getElementById("shot-display").textContent=shotSeconds;
    document.getElementById("shot-btn").textContent=shotSeconds;
    if(shotSeconds<=5)document.getElementById("shot-display").style.color="#A32D2D";
    if(shotSeconds<=0){
      clearInterval(shotTimer);shotTimer=null;
      document.getElementById("shot-display").textContent="TIME";
      document.getElementById("shot-display").style.color="#A32D2D";
      document.getElementById("shot-btn").textContent="TIME";
      try{navigator.vibrate&&navigator.vibrate([200,100,200]);}catch(e){}
      setTimeout(function(){stopShotClock();},3000);
    }
  },1000);
}
function stopShotClock(){
  if(shotTimer){clearInterval(shotTimer);shotTimer=null;}
  document.getElementById("shot-overlay").style.display="none";
  document.getElementById("shot-display").style.color="#A32D2D";
  document.getElementById("shot-btn").className="shot-btn";
  document.getElementById("shot-btn").innerHTML="SHOT<br>CLOCK";
}

function searchPlayer(q){
  var results=document.getElementById("search-results");
  var map=document.getElementById("table-map");
  if(!q||q.length<1||!lastState||!lastState.tournament){results.style.display="none";map.style.display="";return;}
  var tm=lastState.tournament.tableMap||[];
  var matches=[];
  var ql=q.toLowerCase();
  for(var i=0;i<tm.length;i++){
    var t=tm[i];
    for(var j=0;j<t.players.length;j++){
      var p=t.players[j];
      if(p.name.toLowerCase().indexOf(ql)>=0){
        matches.push({name:p.name,tableNum:t.num,seatNum:p.seatNum});
      }
    }
  }
  if(matches.length===0){results.style.display="block";results.innerHTML='<div style="padding:16px;text-align:center;color:#888780;font-size:13px">No matches</div>';map.style.display="none";return;}
  var html="";
  matches.forEach(function(p){html+='<div class="search-result"><span class="search-result-name">'+p.name+(p.country?" "+countryFlag(p.country):"")+'</span><span class="search-result-seat">T'+p.tableNum+' S'+p.seatNum+'</span></div>';});
  results.innerHTML=html;results.style.display="block";map.style.display="none";
}

function lockBtns(tNum,sNum){
  var lk=getLock(tNum,sNum);
  return '<div class="seat-actions-m">'
    +'<button class="sa-btn sa-lock'+(lk==="move"?" active":"")+'" onclick="event.stopPropagation();lockToggle('+tNum+','+sNum+',1)">Lock moves</button>'
    +'<button class="sa-btn sa-lock'+(lk==="reg"?" active":"")+'" onclick="event.stopPropagation();lockToggle('+tNum+','+sNum+',2)">Lock reg</button>'
    +'<button class="sa-btn sa-lock'+(lk==="all"?" active":"")+'" onclick="event.stopPropagation();lockToggle('+tNum+','+sNum+',3)">Lock all</button>'
    +(lk?'<button class="sa-btn sa-lock" onclick="event.stopPropagation();lockToggle('+tNum+','+sNum+',0)">Unlock</button>':'')
    +'</div>';
}

`;

const COUNTER_SUGGEST_JS = `
function showSuggest(q){
  var sl=document.getElementById("suggest-list");
  if(!q||q.length<1||!memberList.length){sl.className="suggest-list";return;}
  var ql=q.toLowerCase();
  var matches=memberList.filter(function(m){return m.name.toLowerCase().indexOf(ql)>=0;}).slice(0,8);
  if(!matches.length){sl.className="suggest-list";return;}
  sl.innerHTML=matches.map(function(m){
    return '<div class="suggest-item" onmousedown="selectSuggest(this)" data-name="'+m.name.replace(/"/g,'')+'">'+m.name+'<span class="suggest-id">'+(m.member_id||'')+'</span></div>';
  }).join("");
  sl.className="suggest-list show";
}
function selectSuggest(el){
  var name=el.getAttribute("data-name");
  scanInput.value=name;
  document.getElementById("suggest-list").className="suggest-list";
  doScan();
}
`;




function getFloorHTML() {
  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="SPC Floor"><link rel="apple-touch-icon" href="/display/spc-logo.png"><title>SPC Floor</title><style>*{box-sizing:border-box;margin:0;padding:0;-webkit-tap-highlight-color:transparent}html,body{background:#FFFFFF;color:#2C2C2A;font-family:-apple-system,BlinkMacSystemFont,sans-serif;overflow-x:hidden;min-height:100vh}.header{background:#2C2C2A;border-bottom:1px solid rgba(255,255,255,.14);padding:12px 16px;display:flex;align-items:center;justify-content:space-between;position:sticky;top:0;z-index:10}.brand{font-size:14px;font-weight:700;letter-spacing:2px;color:#FFFFFF;text-transform:uppercase}.conn-dot{width:8px;height:8px;border-radius:50%;background:#A32D2D;transition:.3s}.conn-dot.connected{background:#2E7D46}.move-banner{background:#FBF1DF;border-bottom:1px solid #D3D1C7;padding:10px 16px;display:flex;align-items:center;gap:10px}.move-banner-text{font-size:13px;color:#2C2C2A;font-weight:600;flex:1}.move-cancel{padding:10px 12px;background:#FFFFFF;border:1px solid #A32D2D;color:#A32D2D;border-radius:6px;font-size:13px;cursor:pointer;font-weight:600;min-height:44px}.clock-bar{background:#FFFFFF;border-bottom:1px solid #D3D1C7;padding:12px 16px;text-align:center}.clock-event{font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#5F5E5A;margin-bottom:2px}.clock-level{font-size:13px;letter-spacing:2px;color:#888780;text-transform:uppercase;margin-bottom:5px}.clock-time{font-size:48px;font-weight:700;letter-spacing:-1px;line-height:1;color:#2C2C2A;font-variant-numeric:tabular-nums}.clock-time.warn{color:#9C6B14}.clock-time.danger{color:#A32D2D}.clock-blinds{display:flex;justify-content:center;gap:18px;margin-top:7px}.blind-item{text-align:center}.blind-lbl{font-size:13px;letter-spacing:1.5px;text-transform:uppercase;color:#888780;margin-bottom:2px}.blind-val{font-size:16px;font-weight:700;color:#2C2C2A}.stats-row{display:flex;border-bottom:1px solid #D3D1C7}.stat{flex:1;padding:9px 6px;text-align:center;border-right:1px solid #D3D1C7}.stat:last-child{border-right:none}.stat-lbl{font-size:13px;letter-spacing:1px;text-transform:uppercase;color:#888780;margin-bottom:2px}.stat-val{font-size:17px;font-weight:700;color:#2C2C2A}.stat-val.green{color:#2E7D46}.reentry-bar{display:flex;align-items:center;justify-content:space-between;padding:8px 16px;border-bottom:1px solid #D3D1C7;font-size:13px}.reentry-bar.open{background:#EAF5EE}.reentry-bar.closed{background:#FCEBEB}.reentry-label{font-weight:700}.reentry-bar.open .reentry-label{color:#2E7D46}.reentry-bar.closed .reentry-label{color:#A32D2D}.reentry-desc{color:#5F5E5A;font-size:13px}.section{padding:12px 16px}.section-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}.section-title{font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#5F5E5A;font-weight:600}.section-action{padding:10px 12px;background:#FFFFFF;border:1px solid #2C2C2A;color:#2C2C2A;border-radius:6px;font-size:13px;font-weight:600;cursor:pointer;min-height:44px}.act-row{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:8px}.act-btn{padding:14px;border-radius:10px;font-size:14px;font-weight:700;border:none;cursor:pointer;min-height:44px}.register-btn{background:#2E7D46;color:#FFFFFF}.bust-btn{background:#A32D2D;color:#fff}.undo-btn{background:#EAF5EE;color:#2E7D46;border:1px solid #2E7D46;font-size:13px;padding:10px;min-height:44px}.undo-bust-btn{background:#FCEBEB;color:#A32D2D;border:1px solid #A32D2D;font-size:13px;padding:10px;min-height:44px}.clock-btns{display:grid;grid-template-columns:1fr 1fr;gap:8px}.clk-btn{padding:12px;border-radius:10px;font-size:13px;font-weight:600;cursor:pointer;background:#FFFFFF;border:1px solid #D3D1C7;color:#2C2C2A;min-height:44px}.clk-btn.play-pause{grid-column:span 2;background:#2E7D46;border-color:#2E7D46;color:#FFFFFF;font-size:15px;padding:14px}.clk-btn.play-pause.running{background:#A32D2D;border-color:#A32D2D;color:#FFFFFF}.unseated-section{background:#FBF1DF;border-top:1px solid #D3D1C7;border-bottom:1px solid #D3D1C7;padding:12px 16px}.unseated-title{font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#9C6B14;margin-bottom:8px;font-weight:600}.unseated-row{display:flex;align-items:center;padding:8px 0;border-bottom:1px solid #D3D1C7;min-height:44px}.unseated-row:last-child{border-bottom:none}.unseated-name{flex:1;font-size:15px;color:#2C2C2A;font-weight:500}.assign-btn{padding:10px 14px;border:1px solid #2C2C2A;border-radius:6px;background:#FFFFFF;color:#2C2C2A;font-size:13px;font-weight:600;cursor:pointer;min-height:44px}.table-map{display:grid;grid-template-columns:repeat(2,1fr);gap:10px;padding:12px}.table-card{background:#FFFFFF;border:1px solid #2C2C2A;border-radius:8px;padding:14px 10px;text-align:center;cursor:pointer;transition:.15s;min-height:44px}.table-card:active{transform:scale(.96)}.table-card.short{background:#FCEBEB;border:1.5px solid #A32D2D}.table-card.dest{border:1.5px solid #2E7D46;background:#EAF5EE}.table-num{font-size:30px;font-weight:500;line-height:1;color:#2C2C2A;margin-bottom:3px}.table-card.short .table-num{color:#501313}.table-count{font-size:14px;color:#5F5E5A}.table-card.short .table-count{color:#A32D2D}.table-bar{height:3px;background:#D3D1C7;border-radius:2px;margin-top:6px;overflow:hidden}.table-bar-fill{height:100%;background:#2E7D46;border-radius:2px}.table-bar-fill.near{background:#9C6B14}.table-bar-fill.full{background:#A32D2D}.divider{height:1px;background:#D3D1C7;margin:0 16px}.toast{position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#2E7D46;color:#FFFFFF;padding:10px 22px;border-radius:8px;font-size:14px;font-weight:600;opacity:0;transition:.3s;pointer-events:none;z-index:9999;white-space:normal;width:max-content;max-width:calc(100% - 32px);text-align:center}.toast.show{opacity:1}.toast.error{background:#A32D2D;color:#fff}.toast.warn{background:#9C6B14;color:#fff}.modal-bg{position:fixed;inset:0;background:#FFFFFF;z-index:1000;display:none;flex-direction:column}.modal-bg.show{display:flex}.modal-header{background:#2C2C2A;border-bottom:1px solid rgba(255,255,255,.14);padding:12px 16px;display:flex;align-items:center;gap:14px}.modal-back{background:transparent;border:none;color:#FFFFFF;font-size:22px;cursor:pointer;padding:0;min-height:44px;min-width:44px}.modal-title{font-size:16px;font-weight:700;color:#FFFFFF;flex:1}.modal-content{flex:1;overflow-y:auto;padding:14px}.seat-list{display:flex;flex-direction:column;gap:0}.seat-row-m{background:#FFFFFF;border-bottom:1px solid #D3D1C7;padding:10px 12px;cursor:pointer;transition:.12s;min-height:44px}.seat-row-m:last-child{border-bottom:none}.seat-row-m.empty-seat{background:#FFFFFF}.seat-row-m.dest-seat{border-left:3px solid #2E7D46;background:#EAF5EE}.seat-row-m.selected-seat{border-left:3px solid #2C2C2A;background:#F1EFE8}.seat-row-m.locked-seat{border-left:3px solid #A32D2D}.seat-top{display:flex;align-items:flex-start;gap:8px}.seat-n-m{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:4px;font-size:13px;font-weight:600;background:#2C2C2A;color:#FFFFFF;flex-shrink:0}.seat-n-m.empty{background:#FFFFFF;border:1px solid #B4B2A9;color:#888780}.seat-name-m{flex:1;font-size:15px;color:#2C2C2A;font-weight:500;line-height:1.35;overflow-wrap:break-word}.seat-empty-m{flex:1;font-size:15px;color:#888780}.seat-right-m{margin-left:auto;display:flex;align-items:center;gap:6px;flex-shrink:0}.seat-flag-m{font-size:16px;flex-shrink:0;line-height:1}.lock-badge{font-size:13px;font-weight:700;padding:2px 6px;border-radius:3px;letter-spacing:.5px}.lock-badge.lm{background:#FBF1DF;color:#9C6B14;border:1px solid #9C6B14}.lock-badge.lr{background:#EAF0FA;color:#3B5BA6;border:1px solid #3B5BA6}.lock-badge.la{background:#FCEBEB;color:#A32D2D;border:1px solid #A32D2D}.seat-actions-m{display:flex;gap:6px;margin-top:8px;flex-wrap:wrap}.sa-btn{flex:1;min-width:70px;padding:9px 6px;border:none;border-radius:6px;font-size:13px;font-weight:700;cursor:pointer;text-align:center;min-height:44px}.sa-bust{background:#A32D2D;color:#fff}.sa-move{background:#9C6B14;color:#fff}.sa-plain{background:#FFFFFF;color:#2C2C2A;border:1px solid #2C2C2A}.sa-cancel{background:#E7E5DC;color:#2C2C2A}.seat-all-btn{width:100%;margin:4px 0 8px}.seat-ask{margin-top:8px;font-size:15px;font-weight:600;color:#2C2C2A}.unseated-note{display:block;font-size:12px;font-weight:400;color:#9C6B14}.sa-lock{background:#FFFFFF;color:#2C2C2A;border:1px solid #D3D1C7;font-size:13px;min-width:60px;flex:0;min-height:44px}.sa-lock.active{background:#FCEBEB;color:#A32D2D;border-color:#A32D2D}.seat-mode-bar{display:flex;align-items:center;gap:8px;padding:10px 16px;border-bottom:1px solid rgba(255,255,255,.14);background:#2C2C2A}.seat-mode-label{font-size:13px;letter-spacing:1.5px;text-transform:uppercase;color:#B4B2A9;font-weight:600}.seat-mode-btns{display:flex;border-radius:6px;overflow:hidden;border:1px solid rgba(255,255,255,.3)}.seat-mode-btn{padding:10px 14px;font-size:13px;font-weight:600;border:none;cursor:pointer;background:transparent;color:#B4B2A9;transition:.15s;min-height:44px}.seat-mode-btn.active{background:#FFFFFF;color:#2C2C2A}.shot-clock{position:fixed;bottom:80px;right:16px;z-index:200}.shot-btn{width:56px;height:56px;border-radius:50%;border:2px solid #2C2C2A;background:#FFFFFF;color:#2C2C2A;font-size:13px;font-weight:700;cursor:pointer;display:flex;align-items:center;justify-content:center;text-align:center;line-height:1.1;box-shadow:0 4px 16px rgba(0,0,0,.18)}.shot-btn.active{border-color:#A32D2D;background:#FCEBEB;color:#A32D2D;font-size:22px}.shot-overlay{position:fixed;inset:0;background:rgba(255,255,255,.92);display:flex;align-items:center;justify-content:center;z-index:199}.shot-display{font-size:120px;font-weight:700;color:#A32D2D;font-family:monospace}.search-bar{display:flex;gap:8px;padding:8px 16px;border-bottom:1px solid rgba(255,255,255,.14);background:#2C2C2A}.search-input{flex:1;padding:10px 12px;background:#FFFFFF;border:1px solid #D3D1C7;border-radius:6px;color:#2C2C2A;font-size:14px;outline:none;min-height:44px}.search-result{display:flex;justify-content:space-between;align-items:center;padding:10px 16px;border-bottom:1px solid #D3D1C7;min-height:44px}.search-result-name{color:#2C2C2A;font-weight:500;font-size:14px}.search-result-seat{color:#2E7D46;font-weight:700;font-size:15px}.brk-wrap{padding:8px}.brk-title{font-size:18px;font-weight:700;margin-bottom:4px;color:#9C6B14}.brk-title-done{color:#2E7D46}.brk-sub{font-size:13px;color:#5F5E5A;margin-bottom:14px}.brk-tbl{width:100%;border-collapse:collapse;font-size:13px;margin-bottom:16px}.brk-tbl th{font-size:13px;letter-spacing:1px;text-transform:uppercase;padding:6px 8px;border-bottom:1px solid #D3D1C7;color:#5F5E5A;text-align:left}.brk-hf{color:#A32D2D;text-align:center}.brk-ht{color:#2E7D46;text-align:center}.brk-tbl td{padding:8px;border-bottom:1px solid #D3D1C7}.brk-n{color:#2C2C2A;font-weight:500}.brk-f{text-align:center;color:#A32D2D;font-weight:600}.brk-a{text-align:center;color:#888780}.brk-t{text-align:center;color:#2E7D46;font-weight:700}.brk-btns{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}.brk-cancel{padding:10px 18px;background:#FFFFFF;border:1px solid #A32D2D;color:#A32D2D;border-radius:6px;cursor:pointer;font-size:13px;min-height:44px}.brk-ok{padding:10px 18px;background:#2E7D46;border:1px solid #2E7D46;color:#FFFFFF;border-radius:6px;cursor:pointer;font-size:13px;font-weight:700;min-height:44px}.cb-search{padding:10px 14px;border-bottom:1px solid #D3D1C7}.cb-search-input{width:100%;padding:10px 12px;border:1px solid #D3D1C7;border-radius:8px;font-size:15px;color:#2C2C2A;outline:none}.cb-search-input:focus{border-color:#2C2C2A}.cb-row{display:flex;justify-content:space-between;align-items:center;padding:12px 16px;border-bottom:1px solid #D3D1C7;min-height:44px;cursor:pointer}.cb-row:active{background:#FBF1DF}.cb-row-name{font-size:15px;color:#2C2C2A;font-weight:600}.cb-row-meta{font-size:13px}.cb-empty{padding:20px 16px;color:#888780;font-size:13px}.cb-confirm{padding:16px}.cb-confirm-box{background:#FBF1DF;border:1px solid #D3D1C7;border-radius:8px;padding:16px;font-size:14px;color:#2C2C2A;line-height:1.6}.cb-confirm-actions{display:flex;gap:10px;margin-top:16px}.cb-btn{flex:1;padding:14px;border-radius:10px;font-size:14px;font-weight:700;border:none;cursor:pointer;min-height:44px}.cb-btn-back{background:#FFFFFF;border:1px solid #D3D1C7;color:#2C2C2A}.cb-btn-confirm{background:#2E7D46;color:#FFFFFF}.chip-badge{font-size:12px;font-weight:700;color:#2E7D46;background:#E8F3EC;border-radius:10px;padding:2px 8px;margin-right:6px}.chip-badge.none{color:#888780;background:#F1EFE8;font-weight:400}.chip-prog{display:flex;align-items:center;gap:10px;padding:8px 14px;font-size:13px;color:#444441}.chip-prog-bar{flex:1;height:6px;background:#D3D1C7;border-radius:3px;overflow:hidden}.chip-prog-fill{display:block;height:100%;background:#BA7517}.chip-prog-fill.done{background:#2E7D46}.sa-chips{background:#FFFFFF;border:1px solid #BA7517;color:#BA7517}.chip-input{width:100%;box-sizing:border-box;font-size:28px;padding:12px;margin-top:10px;border:2px solid #D3D1C7;border-radius:8px;text-align:center}.chip-err{color:#A32D2D;font-size:13px;margin-top:8px}.chip-warn{background:#FFF4E0;border:1px solid #BA7517;color:#7A4B00;border-radius:6px;padding:8px 10px;margin-top:8px;font-size:13px}.chip-big{font-size:36px;font-weight:700;text-align:center;margin:8px 0}.clock-next{text-align:center;font-size:13px;color:#5F5E5A;margin-top:6px}.clock-seats{font-size:14px;font-weight:700;color:#2C2C2A;padding:2px 0 6px}html,body{height:100%}body{display:flex;flex-direction:column;height:100vh;height:100dvh;min-height:0;overflow:hidden}.header{position:static;flex:0 0 auto}.pg-dots{display:flex;gap:2px}.pg-dot{width:28px;height:28px;background:transparent;border:0;padding:0;cursor:pointer;position:relative}.pg-dot::before{content:"";position:absolute;left:9px;top:9px;width:10px;height:10px;border-radius:50%;border:1px solid #FFFFFF;box-sizing:border-box}.pg-dot.on::before{background:#FFFFFF}.pager{flex:1;min-height:0;display:flex;overflow-x:auto;overflow-y:hidden;scroll-snap-type:x mandatory;overscroll-behavior-x:contain;-webkit-overflow-scrolling:touch;scrollbar-width:none}.pager::-webkit-scrollbar{display:none}.pg{flex:0 0 100%;width:100%;min-width:0;overflow-y:auto;overflow-x:hidden;scroll-snap-align:start;scroll-snap-stop:always}.rs-ctl{padding:10px 16px;border-bottom:1px solid #D3D1C7;position:sticky;top:0;background:#FFFFFF;z-index:5}.rs-sort{display:flex;gap:8px;margin-bottom:8px}.rs-sortbtn{flex:1;min-height:44px;background:#FFFFFF;border:1px solid #2C2C2A;color:#2C2C2A;border-radius:6px;font-size:14px;font-weight:600;cursor:pointer}.rs-sortbtn.on{background:#2C2C2A;color:#FFFFFF}.rs-ctl .search-input{width:100%;box-sizing:border-box;font-size:16px}.rs-count{font-size:13px;color:#5F5E5A;margin-top:6px}.rs-row{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:44px;padding:8px 16px;border-bottom:1px solid #EEEDE6;font-size:15px}.rs-name{flex:1;min-width:0;word-wrap:break-word}.rs-st{flex:0 0 auto;font-size:14px;font-weight:600;color:#2E7D46;text-align:right}.rs-st.bust{color:#A32D2D}.rs-st.wait{color:#BA7517}.rs-grp{background:#F1EFE8;font-size:13px;letter-spacing:1px;text-transform:uppercase;color:#5F5E5A;font-weight:700;padding:8px 16px}.rs-empty{padding:24px 16px;text-align:center;color:#888780;font-size:14px}.st-row{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:44px;padding:10px 16px;border-bottom:1px solid #EEEDE6;font-size:15px}.st-row.brk{color:#5F5E5A;font-style:italic}.st-row.past{opacity:.4}.st-row.cur{background:#FBF1DF;border-left:4px solid #BA7517;padding-left:12px;font-weight:700;opacity:1}.st-now{flex:0 0 auto;font-size:13px;letter-spacing:1.5px;color:#BA7517;font-weight:700;font-style:normal}.ev-pick{display:flex;align-items:center;gap:8px;border:0;border-radius:6px;padding:7px 12px;background:#888780;color:#04080a;font-size:17px;font-weight:800;letter-spacing:.5px;text-transform:uppercase;min-height:40px;max-width:55vw}.ev-pick span{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.ev-caret{width:0;height:0;border-left:6px solid transparent;border-right:6px solid transparent;border-top:7px solid #04080a;flex-shrink:0}.ev-sheet{position:fixed;top:0;left:0;right:0;bottom:0;z-index:1500;background:rgba(0,0,0,.55)}.ev-sheet-box{position:absolute;left:0;right:0;top:0;background:#FFFFFF;padding:14px 16px 16px;border-radius:0 0 12px 12px;max-height:80vh;overflow:auto}.ev-sheet-title{font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#5F5E5A;font-weight:700;margin-bottom:10px}.ev-row{display:flex;align-items:center;gap:12px;width:100%;min-height:56px;margin-bottom:8px;padding:8px 12px;background:#FFFFFF;border:1px solid #D3D1C7;border-radius:8px;text-align:left;color:#2C2C2A}.ev-row.cur{border:2px solid #2C2C2A;background:#F4F3EE}.ev-row-bar{width:8px;align-self:stretch;border-radius:4px;flex-shrink:0}.ev-row-name{flex:1;font-size:20px;font-weight:800;text-transform:uppercase;letter-spacing:.3px}.ev-row-st{font-size:12px;font-weight:700;letter-spacing:1.5px;color:#5F5E5A}.ev-row-st.running{color:#2E7D46}.ev-sheet-close{display:block;width:100%;min-height:44px;margin-top:4px;padding:10px 12px;background:#FFFFFF;border:1px solid #2C2C2A;color:#2C2C2A;border-radius:6px;font-size:15px;font-weight:600}</style></head><body><div class="header"><button class="ev-pick" id="ev-pick" onclick="openEventPicker()"><span id="ev-pick-name">Choose event</span><span class="ev-caret"></span></button><div class="pg-dots"><button class="pg-dot on" id="pgd0" onclick="goPage(0)" aria-label="Tables"></button><button class="pg-dot" id="pgd1" onclick="goPage(1)" aria-label="Roster"></button><button class="pg-dot" id="pgd2" onclick="goPage(2)" aria-label="Blinds"></button></div><div class="conn-dot" id="dot"></div></div><div class="pager" id="pager"><div class="pg" id="pg0"><div class="move-banner" id="move-banner" style="display:none"><span class="move-banner-text" id="move-banner-text"></span><button class="move-cancel" onclick="cancelMove()">Cancel</button></div><div class="clock-bar"><div class="clock-event" id="ev-name">--</div><div class="clock-level" id="cl-level">--</div><div class="clock-time" id="cl-time">--:--</div><div class="clock-blinds" id="cl-blinds"></div><div class="clock-next" id="cl-next"></div></div><div class="stats-row"><div class="stat"><div class="stat-lbl">Players</div><div class="stat-val" id="st-players">-</div></div><div class="stat"><div class="stat-lbl">Tables</div><div class="stat-val" id="st-tables">-</div></div><div class="stat"><div class="stat-lbl">Entries</div><div class="stat-val" id="st-entries">-</div></div><div class="stat"><div class="stat-lbl">Prize pool</div><div class="stat-val green" id="st-prize">-</div></div></div><div style="padding:10px 16px;border-bottom:1px solid #D3D1C7"><button style="width:100%;padding:10px 12px;background:#FFFFFF;border:1px solid #2C2C2A;color:#2C2C2A;border-radius:6px;font-size:13px;font-weight:600;cursor:pointer;min-height:44px" onclick="openPayoutsModal()">S$ ITM Payouts</button><button style="width:100%;padding:10px 12px;margin-top:8px;background:#FFFFFF;border:1px solid #c8973a;color:#9C6B14;border-radius:6px;font-size:13px;font-weight:600;cursor:pointer;min-height:44px" onclick="openRedrawFinalModal()">Redraw final table</button></div><div class="reentry-bar closed" id="reentry-bar" style="display:none"><span class="reentry-label" id="re-label"></span><span class="reentry-desc" id="re-desc"></span></div><div class="unseated-section" id="unseated-section" style="display:none"><div class="unseated-title" id="unseated-title">Awaiting seats</div><div id="unseated-list"></div></div><div class="seat-mode-bar"><span class="seat-mode-label">Seating</span><div class="seat-mode-btns"><button class="seat-mode-btn" id="mode-auto" onclick="setMode(\'auto\')">Auto</button><button class="seat-mode-btn" id="mode-manual" onclick="setMode(\'manual\')">Manual</button></div></div><div class="section"><div class="section-head"><span class="section-title">Clock control</span></div><div class="clock-btns"><button class="clk-btn play-pause" id="pp-btn" onclick="act(\'clock-toggle\')">Start</button><button class="clk-btn" onclick="clockAct(\'prev\')">Prev level</button><button class="clk-btn" onclick="clockAct(\'next\')">Next level</button><button class="clk-btn" onclick="clockAct(\'minus1\')">- 1 min</button><button class="clk-btn" onclick="clockAct(\'plus1\')">+ 1 min</button></div></div><div class="divider"></div><div class="section"><div class="section-head"><span class="section-title">Table map</span><button class="section-action" onclick="openTablePicker()">+ Open table</button></div><div class="clock-seats" id="cl-seats"></div></div><div class="search-bar"><input class="search-input" type="text" id="player-search" placeholder="Find player..." oninput="searchPlayer(this.value)"/></div><div id="search-results" style="display:none"></div><div class="table-map" id="table-map"></div><div class="divider"></div><div class="section"><div class="section-head"><span class="section-title">Player actions</span></div><div class="act-row"><button class="act-btn register-btn" onclick="act(\'register-next\')">+ Register</button><button class="act-btn bust-btn" onclick="bustRandom()">Bust out</button></div><div class="act-row"><button class="act-btn undo-btn" onclick="act(\'undo-register\')">Undo register</button><button class="act-btn undo-bust-btn" onclick="act(\'undo-bust\')">Undo bust</button></div><div class="act-row"><button class="act-btn" style="grid-column:span 2;background:#FFFFFF;border:1px solid #5a8ac8;color:#5a8ac8" onclick="openCorrectModal()">Correct a bust</button></div></div></div><div class="pg" id="pg1"><div class="rs-ctl"><div class="rs-sort"><button class="rs-sortbtn on" id="rs-by-name" onclick="setRosterSort(\'name\')">By name</button><button class="rs-sortbtn" id="rs-by-table" onclick="setRosterSort(\'table\')">By table</button></div><input class="search-input" type="text" id="roster-search" placeholder="Find player..." autocomplete="off" oninput="rosterSearch(this.value)"/><div class="rs-count" id="roster-count"></div></div><div id="roster-list"></div></div><div class="pg" id="pg2"><div id="struct-list"></div></div></div><div class="toast" id="toast"></div><div class="modal-bg" id="modal"><div class="modal-header"><button class="modal-back" onclick="closeModal()">&lt;</button><div class="modal-title" id="modal-title">Table</div><button id="ct-btn" style="display:none;padding:8px 12px;background:#FFFFFF;border:1px solid #A32D2D;border-radius:6px;color:#A32D2D;font-size:13px;font-weight:700;cursor:pointer;min-height:36px" onclick="startCloseTable()">Close table</button><button id="bt-btn" style="display:none;padding:8px 12px;background:#FFFFFF;border:1px solid #9C6B14;border-radius:6px;color:#9C6B14;font-size:13px;font-weight:700;cursor:pointer;min-height:36px" onclick="breakTable()">Break</button></div><div class="modal-content" id="modal-content"></div></div><div class="modal-bg" id="correct-modal"><div class="modal-header"><button class="modal-back" onclick="closeCorrectModal()">&lt;</button><div class="modal-title" id="correct-modal-title">Correct a bust</div></div><div class="modal-content" id="correct-modal-content"></div></div><div class="modal-bg" id="payouts-modal"><div class="modal-header"><button class="modal-back" onclick="closePayoutsModal()">&lt;</button><div class="modal-title">ITM Payouts</div></div><div class="modal-content" id="payouts-modal-content"></div></div><div class="modal-bg" id="redraw-modal"><div class="modal-header"><button class="modal-back" onclick="closeRedrawFinalModal()">&lt;</button><div class="modal-title">Redraw final table</div></div><div class="modal-content" id="redraw-modal-content"></div></div><div class="modal-bg" id="chip-modal"><div class="modal-header"><button class="modal-back" onclick="closeChipModal()">&lt;</button><div class="modal-title">Chip count</div></div><div class="modal-content" id="chip-modal-content"></div></div><div id="ev-sheet" class="ev-sheet" style="display:none" onclick="closeEventPicker()"><div class="ev-sheet-box" onclick="event.stopPropagation()"><div class="ev-sheet-title">Switch event</div><div id="ev-sheet-list"></div><button class="ev-sheet-close" onclick="closeEventPicker()">Close</button></div></div><div id="ev-loading" style="display:none;position:fixed;top:0;left:0;right:0;bottom:0;z-index:5;background:#FFFFFF;padding:90px 16px 0;text-align:center;color:#5F5E5A;font-size:17px"><div id="ev-loading-text">Loading...</div></div><div id="nl-panel" style="display:none;position:fixed;top:0;left:0;right:0;bottom:0;z-index:1000;background:#FFFFFF;padding:24px 16px;overflow:auto"><div id="nl-title" style="font-size:18px;font-weight:700;margin-bottom:16px;color:#2C2C2A"></div><div id="nl-list"></div><button onclick="checkAgain()" style="display:block;width:100%;min-height:44px;padding:10px 12px;background:#FFFFFF;border:1px solid #2C2C2A;color:#2C2C2A;border-radius:6px;font-size:15px;font-weight:600">Check again</button></div><script>'+SHARED_JS+CLOSE_TABLE_JS+'var clockRunning=false,lastState=null,swapFrom=null,seatAsk=null,assignChoiceId=null,seatAllAsk=false,moveTarget=null,modalTable=null,selectedSeat=null;var pollSeq=0,appliedSeq=0;var eventId=null,eventName="",notLive=false;try{eventId=localStorage.getItem("spc_floor_event");}catch(x){}window.addEventListener("unhandledrejection",function(e){e.preventDefault();});function evUrl(){return "/api/state?event="+encodeURIComponent(eventId);}function rememberEvent(id){try{localStorage.setItem("spc_floor_event",id);}catch(x){}}function hideNotLive(){notLive=false;document.getElementById("nl-panel").style.display="none";}function renderNotLive(evs){var l=document.getElementById("nl-list");l.innerHTML="";evs.forEach(function(e){if(e.id===eventId)return;var b=document.createElement("button");b.style.cssText="display:block;width:100%;min-height:44px;margin-bottom:10px;padding:10px 12px;background:#2C2C2A;color:#FFFFFF;border:0;border-radius:6px;font-size:15px;font-weight:600";b.style.borderLeft="10px solid "+(e.color||"#888780");b.textContent="Switch to "+(e.short||e.name||e.id);b.onclick=function(){chooseEvent(e.id,e.short||e.name,e.color);};l.appendChild(b);});}function refreshNotLive(){return fetch("/api/events").then(function(r){return r.json();}).then(function(d){renderNotLive(d.events||[]);return d.events||[];}).catch(function(){return [];});}function showNotLive(){hideLoading();notLive=true;document.getElementById("dot").className="conn-dot";document.getElementById("nl-title").textContent=(eventName||"That event")+" is no longer live on the desk.";document.getElementById("nl-panel").style.display="block";refreshNotLive();}var evInfo={short:"",color:""};var loadingEv=false;var evSheetTimer=null;function setEvHeader(short,color){evInfo={short:short||"",color:color||""};var b=document.getElementById("ev-pick");var n=document.getElementById("ev-pick-name");if(n)n.textContent=short||"Choose event";if(b)b.style.background=color||"#888780";}function showLoading(short){loadingEv=true;document.getElementById("ev-loading-text").textContent="Loading "+(short||"event")+"...";document.getElementById("ev-loading").style.display="block";}function hideLoading(){loadingEv=false;document.getElementById("ev-loading").style.display="none";}function resetTransient(){seatAllAsk=false;swapFrom=null;seatAsk=null;assignChoiceId=null;moveTarget=null;selectedSeat=null;modalTable=null;closeTableMode=null;correctModal=null;window._breakData=null;window._redrawData=null;window._chipData=null;var ids=["modal","correct-modal","payouts-modal","redraw-modal","chip-modal"];for(var i=0;i<ids.length;i++){var m=document.getElementById(ids[i]);if(m)m.className="modal-bg";}var mb=document.getElementById("move-banner");if(mb)mb.style.display="none";var ctb=document.getElementById("ct-btn");if(ctb)ctb.style.display="none";var btb=document.getElementById("bt-btn");if(btb)btb.style.display="none";var ps=document.getElementById("player-search");if(ps)ps.value="";var sr=document.getElementById("search-results");if(sr)sr.innerHTML="";var rsb=document.getElementById("roster-search");if(rsb)rsb.value="";rosterQ="";rosterLast="";structSig="";structIdx=-1;clearTimeout(bustToastTimer);var tt=document.getElementById("toast");if(tt)tt.className="toast";}function switchEvent(id,short,color){if(id===eventId&&!notLive){closeEventPicker();return;}resetTransient();eventId=id;eventName=short||"";rememberEvent(id);lastState=null;hideNotLive();closeEventPicker();setEvHeader(short,color);showLoading(short);poll();}function chooseEvent(id,name,color){switchEvent(id,name,color);}function openEventPicker(){document.getElementById("ev-sheet").style.display="block";refreshEventSheet();clearInterval(evSheetTimer);evSheetTimer=setInterval(refreshEventSheet,3000);}function closeEventPicker(){document.getElementById("ev-sheet").style.display="none";clearInterval(evSheetTimer);}function refreshEventSheet(){fetch("/api/events").then(function(r){return r.json();}).then(function(d){renderEventSheet(d.events||[]);}).catch(function(){});}function renderEventSheet(evs){var l=document.getElementById("ev-sheet-list");l.innerHTML="";if(!evs.length){l.textContent="No live events";return;}evs.forEach(function(e){var cur=(e.id===eventId&&!notLive);var b=document.createElement("button");b.className="ev-row"+(cur?" cur":"");var bar=document.createElement("span");bar.className="ev-row-bar";bar.style.background=e.color||"#888780";var nm=document.createElement("span");nm.className="ev-row-name";nm.textContent=e.short||e.name||e.id;var st=document.createElement("span");st.className="ev-row-st "+(e.status||"");st.textContent=(cur?"CURRENT  ":"")+String(e.status||"").toUpperCase();b.appendChild(bar);b.appendChild(nm);b.appendChild(st);b.onclick=function(){switchEvent(e.id,e.short||e.name,e.color);};l.appendChild(b);});}function checkAgain(){refreshNotLive().then(function(evs){var live=evs.some(function(e){return e.id===eventId;});if(live){hideNotLive();poll();}else showToast("Still not live","warn");});}function loadEvent(){fetch("/api/events").then(function(r){return r.json();}).then(function(d){var evs=d.events||[];if(evs.length===1){chooseEvent(evs[0].id,evs[0].short||evs[0].name,evs[0].color);}else if(evs.length>1){notLive=true;document.getElementById("nl-title").textContent="Choose an event";document.getElementById("nl-panel").style.display="block";renderNotLive(evs);}else{document.getElementById("dot").className="conn-dot";}}).catch(function(){document.getElementById("dot").className="conn-dot";});}function fmt(s){if(!s&&s!==0)return"--:--";if(s<0)s=0;var m=Math.floor(s/60),sec=s%60;return String(m).padStart(2,"0")+":"+String(sec).padStart(2,"0");}function chips(n){if(!n&&n!==0)return"-";if(n>=1000)return(n/1000).toFixed(1).replace(/\.0$/,"")+"K";return n.toLocaleString();}function currency(n){return"S$"+Math.round(n||0).toLocaleString();}function ordinal(n){var s=["th","st","nd","rd"],v=n%100;return n+(s[(v-20)%10]||s[v]||s[0]);}function showToast(msg,type){var t=document.getElementById("toast");t.textContent=msg;t.className="toast show"+(type?" "+type:"");clearTimeout(window._toastT);window._toastT=setTimeout(function(){t.className="toast";},type==="error"?5000:2500);}var bustToastTimer=null;function setBustToast(msg,cls,ms){var t=document.getElementById("toast");t.textContent=msg;t.className="toast show"+(cls?" "+cls:"");clearTimeout(bustToastTimer);bustToastTimer=setTimeout(function(){t.className="toast";},ms);}function splitOf(pos){var sp=(lastState&&lastState.tournament&&lastState.tournament.payoutSplits)||[];for(var si=0;si<sp.length;si++){if(pos>=sp[si].from&&pos<=sp[si].to)return sp[si];}return null;}function lookupBustPayout(pos,data){var sps=(data.tournament&&data.tournament.payoutSplits)||[];for(var si=0;si<sps.length;si++){if(pos>=sps[si].from&&pos<=sps[si].to)return(data.tournament.dealMade&&sps[si].dealShare!=null)?sps[si].dealShare:sps[si].share;}var pt=(data.tournament&&data.tournament.payoutTable)||[];for(var i=0;i<pt.length;i++){if(pt[i].position===pos){var r=pt[i];return(data.tournament.dealMade&&r.dealAmount!=null)?r.dealAmount:(r.amount||0);}}return 0;}function showBustToast(name,pos,amt){var sg=splitOf(pos);var msg=name+" · Busted "+(sg?ordinal(sg.from)+"=":ordinal(pos))+satBubbleTag(pos)+(amt>0?" · "+currency(amt):"")+satSeatTag(pos);setBustToast(msg,"error",4000);}function ordSafe(n){return n==null?"?":ordinal(n);}function bustedList(){var bp=(lastState&&lastState.tournament&&lastState.tournament.bustedPositions)||{};var arr=[];for(var n in bp){arr.push({id:bp[n].id,name:n,position:bp[n].position,bustedAt:bp[n].bustedAt||0});}arr.sort(function(a,b){return b.bustedAt-a.bustedAt;});return arr;}function activeListForCorrect(){var out=[];if(!lastState||!lastState.tournament)return out;var tm=lastState.tournament.tableMap||[];for(var i=0;i<tm.length;i++){for(var j=0;j<tm[i].players.length;j++){var p=tm[i].players[j];out.push({id:p.id,name:p.name,tableNum:tm[i].num,seatNum:p.seatNum});}}var uns=lastState.tournament.unseated||[];for(var k=0;k<uns.length;k++)out.push({id:uns[k].id,name:uns[k].name,tableNum:null,seatNum:null});return out;}function openCorrectModal(){if(bustedList().length===0){showToast("No busted players yet","warn");return;}correctModal={step:1,wrongId:null,wrongName:null,wrongPos:null,intendedId:null,intendedName:null,intendedActive:null,intendedPos:null};document.getElementById("correct-modal").className="modal-bg show";renderCorrectModal();}function closeCorrectModal(){correctModal=null;document.getElementById("correct-modal").className="modal-bg";}function setCorrectSearch(){renderCorrectResults();}function pickWrong(id,name,pos){correctModal={step:2,wrongId:id,wrongName:name,wrongPos:pos,intendedId:null,intendedName:null,intendedActive:null,intendedPos:null};renderCorrectModal();}function pickIntended(id,name,isActive,pos){correctModal.step=3;correctModal.intendedId=id;correctModal.intendedName=name;correctModal.intendedActive=isActive;correctModal.intendedPos=pos;renderCorrectModal();}function backCorrectModal(){if(!correctModal)return;if(correctModal.step===3){correctModal.step=2;correctModal.intendedId=null;}else if(correctModal.step===2){correctModal={step:1,wrongId:null,wrongName:null,wrongPos:null};}renderCorrectModal();}function confirmCorrectModal(){var cm=correctModal;if(!cm||cm.step!==3)return;sendAction({type:"swap-bust",wrongId:cm.wrongId,intendedId:cm.intendedId}).then(function(){closeCorrectModal();setBustToast(cm.intendedName+" · now "+ordSafe(cm.wrongPos),"error",4000);});}function renderCorrectModal(){if(!correctModal)return;var el=document.getElementById("correct-modal-content");if(correctModal.step===1||correctModal.step===2){var isStep1=correctModal.step===1;document.getElementById("correct-modal-title").textContent=isStep1?"Correct a bust":"Who should it have been?";el.innerHTML=(isStep1?"":"<div style=\\"padding:10px 16px;font-size:13px;color:#5F5E5A;border-bottom:1px solid #D3D1C7\\">"+correctModal.wrongName+" was recorded finishing "+ordSafe(correctModal.wrongPos)+".</div>")+"<div class=\\"cb-search\\"><input class=\\"cb-search-input\\" id=\\"cb-search-input\\" placeholder=\\""+(isStep1?"Search busted players...":"Search active or busted players...")+"\\" oninput=\\"setCorrectSearch()\\"></div>"+"<div id=\\"cb-results\\"></div>";var si=document.getElementById("cb-search-input");if(si)si.focus();renderCorrectResults();} else if(correctModal.step===3){document.getElementById("correct-modal-title").textContent="Confirm correction";var cm=correctModal;var msg;if(cm.intendedActive){var amt=lookupBustPayout(cm.wrongPos,lastState);msg="<strong>"+cm.intendedName+"</strong> will be recorded as finishing <strong>"+ordSafe(cm.wrongPos)+"</strong>"+(amt>0?(" · <strong style=\\"color:#2E7D46\\">"+currency(amt)+"</strong>"):"")+".<br><strong>"+cm.wrongName+"</strong> returns to play.";} else {var amt1=lookupBustPayout(cm.wrongPos,lastState);var amt2=lookupBustPayout(cm.intendedPos,lastState);msg="<strong>"+cm.intendedName+"</strong> will be recorded as finishing <strong>"+ordSafe(cm.wrongPos)+"</strong>"+(amt1>0?(" · <strong style=\\"color:#2E7D46\\">"+currency(amt1)+"</strong>"):"")+".<br>"+"<strong>"+cm.wrongName+"</strong> will be recorded as finishing <strong>"+ordSafe(cm.intendedPos)+"</strong>"+(amt2>0?(" · <strong style=\\"color:#2E7D46\\">"+currency(amt2)+"</strong>"):"")+".<br>Both stay busted - only their finishing positions trade.";}el.innerHTML="<div class=\\"cb-confirm\\"><div class=\\"cb-confirm-box\\">"+msg+"</div><div class=\\"cb-confirm-actions\\"><button class=\\"cb-btn cb-btn-back\\" onclick=\\"backCorrectModal()\\">Back</button><button class=\\"cb-btn cb-btn-confirm\\" onclick=\\"confirmCorrectModal()\\">Confirm correction</button></div></div>";}}function renderCorrectResults(){var el=document.getElementById("cb-results");if(!el||!correctModal)return;var q=((document.getElementById("cb-search-input")||{}).value||"").toLowerCase();var html;if(correctModal.step===1){var rows=bustedList().filter(function(p){return !q||p.name.toLowerCase().indexOf(q)>=0;});html=rows.length?rows.map(function(p){return "<div class=\\"cb-row\\" onclick=\\"pickWrong(\'"+p.id+"\',\'"+p.name.replace(/\'/g,"")+"\',"+p.position+")\\"><span class=\\"cb-row-name\\">"+p.name+"</span><span class=\\"cb-row-meta\\" style=\\"color:#A32D2D\\">Busted "+ordSafe(p.position)+"</span></div>";}).join(""):"<div class=\\"cb-empty\\">No matching players.</div>";} else {var act=activeListForCorrect().filter(function(p){return p.id!==correctModal.wrongId;});var bst=bustedList().filter(function(p){return p.id!==correctModal.wrongId;});var cand=act.map(function(p){return {id:p.id,name:p.name,active:true,tableNum:p.tableNum,seatNum:p.seatNum};}).concat(bst.map(function(p){return {id:p.id,name:p.name,active:false,position:p.position};}));if(q)cand=cand.filter(function(p){return p.name.toLowerCase().indexOf(q)>=0;});html=cand.length?cand.map(function(p){var meta=p.active?("Active · T"+(p.tableNum||"?")+" S"+(p.seatNum||"?")):("Busted "+ordSafe(p.position));var mc=p.active?"#2E7D46":"#A32D2D";return "<div class=\\"cb-row\\" onclick=\\"pickIntended(\'"+p.id+"\',\'"+p.name.replace(/\'/g,"")+"\',"+(p.active?"true":"false")+","+(p.active?"null":p.position)+")\\"><span class=\\"cb-row-name\\">"+p.name+"</span><span class=\\"cb-row-meta\\" style=\\"color:"+mc+"\\">"+meta+"</span></div>";}).join(""):"<div class=\\"cb-empty\\">No matching players.</div>";}el.innerHTML=html;}function openRedrawFinalModal(){if(!lastState||!lastState.tournament){showToast("Not connected yet","warn");return;}var t=lastState.tournament;var tm=t.tableMap||[];var active=[];for(var i=0;i<tm.length;i++){for(var j=0;j<tm[i].players.length;j++){var p=tm[i].players[j];active.push({id:p.id,name:p.name,country:p.country||null,tableNum:tm[i].num,seatNum:p.seatNum});}}var uns=t.unseated||[];for(var k=0;k<uns.length;k++)active.push({id:uns[k].id,name:uns[k].name,country:uns[k].country||null,tableNum:null,seatNum:null});if(active.length===0){showToast("No active players to redraw","warn");return;}var occTables=[];for(var i=0;i<tm.length;i++)if(tm[i].count>0)occTables.push(tm[i].num);occTables.sort(function(a,b){return a-b;});var destTable=occTables.length?occTables[0]:null;if(!destTable){showToast("No occupied table to redraw onto","warn");return;}var spt=t.seatsPerTable||9;var result=computeFinalTableRedraw({players:active,destTable:destTable,seatsPerTable:spt,seatLocks:t.seatLocks||{}});if(!result.ok){showToast("Cannot redraw - "+result.neededCount+" players but only "+result.availableCount+" open seats at Table "+destTable,"error");return;}window._redrawData={stage:"preview",destTable:destTable,assignments:result.assignments};document.getElementById("redraw-modal").className="modal-bg show";renderRedrawFinalPreview();}function closeRedrawFinalModal(){window._redrawData=null;document.getElementById("redraw-modal").className="modal-bg";}function renderRedrawFinalPreview(){var rd=window._redrawData;if(!rd)return;var done=rd.stage==="done";var rows="";for(var i=0;i<rd.assignments.length;i++){var a=rd.assignments[i];var from=a.fromTable?("T"+a.fromTable+" S"+a.fromSeat):"(awaiting seat)";rows+="<tr><td class=brk-n>"+a.name+(a.country?" "+countryFlag(a.country):"")+"</td><td class=brk-f>"+from+"</td><td class=brk-a>→</td><td class=brk-t>T"+a.tableNum+" S"+a.seatNum+"</td></tr>";}var title=done?"✓ Final Table Redrawn":"🏆 Redraw Final Table?";var sub=rd.assignments.length+" player"+(rd.assignments.length!==1?"s":"")+" "+(done?"seated at":"to be randomly seated at")+" Table "+rd.destTable+(done?"":" - every other table closes");var btns=done?"<div class=brk-btns><button class=brk-ok onclick=closeRedrawFinalModal()>Done</button></div>":"<div class=brk-btns><button class=brk-cancel onclick=closeRedrawFinalModal()>Cancel</button><button class=brk-ok onclick=confirmRedrawFinal()>✓ Confirm</button></div>";document.getElementById("redraw-modal-content").innerHTML="<div class=brk-wrap><div class=brk-title"+(done?" style=color:#2E7D46":"")+">"+title+"</div><div class=brk-sub>"+sub+"</div><table class=brk-tbl><tr><th>Player</th><th class=brk-hf>From</th><th></th><th class=brk-ht>To</th></tr>"+rows+"</table>"+btns+"</div>";}function confirmRedrawFinal(){var rd=window._redrawData;if(!rd)return;var assList=rd.assignments.map(function(a){return{playerId:a.playerId,tableNum:a.tableNum,seatNum:a.seatNum};});if(rd.stage==="sending")return;var was=rd.stage;rd.stage="sending";sendTracked({type:"redraw-final-table",destTable:rd.destTable,assignments:assList}).then(function(res){if(window._redrawData!==rd)return;if(res&&res.ok&&res.text.indexOf("seats changed")<0){rd.stage="done";renderRedrawFinalPreview();}else closeRedrawFinalModal();},function(){rd.stage=was;});}function openPayoutsModal(){document.getElementById("payouts-modal").className="modal-bg show";renderPayoutsModal();}function closePayoutsModal(){document.getElementById("payouts-modal").className="modal-bg";}function renderPayoutsModal(){var mb=document.getElementById("payouts-modal");if(!mb||mb.className.indexOf("show")<0)return;var el=document.getElementById("payouts-modal-content");var t=(lastState&&lastState.tournament)||{};if(t.satellite){renderSatPayouts(el,t);return;}var pt=(t.payoutTable||[]).slice().sort(function(a,b){return (a.position||0)-(b.position||0);});if(!pt.length){el.innerHTML="<div class=\\"cb-empty\\">No payout ladder set yet.</div>";return;}/* Same collision-safe grouping as the desktop Payouts tab (Feature 1): a position with more than onename attached is shown as a flagged collision rather than silently picking one. */var byPos={};bustedList().forEach(function(p){(byPos[p.position]=byPos[p.position]||[]).push(p.name);});var active=activeListForCorrect();var winnerName=(t.active===1&&active.length===1)?active[0].name:null;var rows=pt.map(function(r){var pos=r.position;var sg=splitOf(pos);if(sg){if(pos!==sg.from)return "";var sa=(t.dealMade&&sg.dealShare!=null)?sg.dealShare:sg.share;return "<div class=\\"cb-row\\"><span class=\\"cb-row-name\\" style=\\"color:#2C2C2A\\">"+ordSafe(sg.from)+"= · "+sg.names.join(" / ")+"</span><span class=\\"cb-row-meta\\" style=\\"color:#2E7D46;font-weight:700\\">"+currency(sa)+" each</span></div>";}var amt=(t.dealMade&&r.dealAmount!=null)?r.dealAmount:(r.amount||0);var names=pos===1&&winnerName?[winnerName]:(byPos[pos]||[]);var label,color;if(names.length>1){label=names.length+" players (!)";color="#A32D2D";}else if(names.length===1){label=names[0];color="#2C2C2A";}else{label="Not yet determined";color="#888780";}return "<div class=\\"cb-row\\"><span class=\\"cb-row-name\\" style=\\"color:"+color+(names.length===1?"":";font-style:italic;font-weight:400")+"\\">"+ordSafe(pos)+" · "+label+"</span><span class=\\"cb-row-meta\\" style=\\"color:#2E7D46;font-weight:700\\">"+currency(amt)+"</span></div>";}).join("");el.innerHTML=rows;}function sendAction(obj){if(!eventId||notLive){showToast(notLive?"Event is no longer live. Choose an event.":"Not connected to an event. Reload this page.","error");return Promise.reject(new Error("no_event"));}var body={};for(var k in obj)body[k]=obj[k];body.event=eventId;var ac=window.AbortController?new AbortController():null;var tm=setTimeout(function(){if(ac)ac.abort();},6000);return fetch("/api/action",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body),signal:ac?ac.signal:undefined}).then(function(r){clearTimeout(tm);if(r.ok)return r;return r.json().catch(function(){return {};}).then(function(j){showToast(j.message||"Action refused","error");if(j.error==="unknown_event")showNotLive();throw new Error(j.error||"refused");});},function(e){clearTimeout(tm);showToast(e&&e.name==="AbortError"?"No response. Check Wi-Fi and the desk before retrying.":"Not sent. Check Wi-Fi and try again.","error");throw e;});}function act(type){sendAction({type:type});}function clockAct(a){sendAction({type:"clock-action",action:a});}function sendTracked(obj){var e0=eventId;return sendAction(obj).then(function(r){return r.json();}).then(function(j){return new Promise(function(done){var t0=Date.now();(function look(){if(e0!==eventId){done({stale:true});return;}fetch("/api/state?event="+encodeURIComponent(e0)).then(function(r){return r.json();}).then(function(d){var l=(d&&d.tournament&&d.tournament.floorResults)||[];for(var i=0;i<l.length;i++)if(l[i].actionId===j.actionId){done(l[i]);return;}again();},again);function again(){if(Date.now()-t0>=5000){done(null);return;}setTimeout(look,500);}})();});}).then(function(res){if(res&&res.stale)return res;if(!res)showToast("Desk didn\'t confirm \u2014 check the table map","error");else if(res.text)showToast(res.text,res.ok?"":"error");poll();return res;});}function renderUnseated(){var unseated=(lastState&&lastState.tournament&&lastState.tournament.unseated)||[];var usec=document.getElementById("unseated-section");if(!unseated.length){usec.style.display="none";return;}usec.style.display="block";document.getElementById("unseated-title").textContent="Awaiting seats ("+unseated.length+")";document.getElementById("unseated-list").innerHTML=seatAllBar(unseated.length)+unseated.map(function(p){var note=[];if(p.was)note.push("was "+p.was);if(p.since)note.push(Math.max(0,Math.floor(((lastState.serverNow||Date.now())-p.since)/60000))+" min");var btn=function(fn,label){return \'<button class="assign-btn" onclick="\'+fn+"(\'"+p.id+"\')\\">"+label+"</button>";};return \'<div class="unseated-row"><span class="unseated-name">\'+p.name+(p.country?" "+countryFlag(p.country):"")+(note.length?\'<span class="unseated-note">\'+note.join(" \u00b7 ")+"</span>":"")+"</span>"+(assignChoiceId===p.id?btn("autoSeat","Auto seat")+btn("chooseSeat","Choose seat")+btn("assignSeat","\u2715"):btn("assignSeat","Assign seat"))+"</div>";}).join("");}function freeSeats(){var t=lastState.tournament,tm=t.tableMap||[],lk=t.seatLocks||{},n=0;for(var i=0;i<tm.length;i++){var used={};for(var j=0;j<tm[i].players.length;j++)used[tm[i].players[j].seatNum]=1;for(var s=1;s<=(tm[i].capacity||9);s++)if(!used[s]&&!lk[tm[i].num+"-"+s])n++;}return n;}function seatAllBar(count){if(count<2)return"";if(!seatAllAsk)return \'<button class="assign-btn seat-all-btn" onclick="askSeatAll(true)">Seat all awaiting</button>\';var free=freeSeats();return \'<div class="seat-ask"><div>Seat \'+count+" awaiting players across the open tables?"+(free<count?" Only "+free+" free seats \u2014 "+(count-free)+" will stay awaiting. Open a table first?":"")+\'</div><div class="seat-actions-m"><button class="sa-btn sa-cancel" onclick="askSeatAll(false)">Cancel</button><button class="sa-btn sa-move" onclick="confirmSeatAll()">Confirm</button></div></div>\';}function askSeatAll(v){seatAllAsk=v;renderUnseated();}function confirmSeatAll(){if(!seatAllAsk)return;seatAllAsk=false;assignChoiceId=null;renderUnseated();sendTracked({type:"seat-all"});}function assignSeat(id){assignChoiceId=assignChoiceId===id?null:id;renderUnseated();}function autoSeat(id){assignChoiceId=null;renderUnseated();sendTracked({type:"assign-seat",playerId:id});}function chooseSeat(id){var p=findFloorPlayer(id);if(!p)return;assignChoiceId=null;swapFrom=null;seatAsk=null;moveTarget={id:id,name:p.name,isAssign:true};showBanner("Assigning "+p.name+" \u2014 tap table then empty seat");renderUnseated();renderTableMap();}function showBanner(text){document.getElementById("move-banner").style.display="flex";document.getElementById("move-banner-text").textContent=text;}function seatOf(id){var tm=(lastState&&lastState.tournament&&lastState.tournament.tableMap)||[];for(var i=0;i<tm.length;i++)for(var j=0;j<tm[i].players.length;j++){var p=tm[i].players[j];if(p.id===id)return{id:id,name:p.name,tableNum:tm[i].num,seatNum:p.seatNum};}return null;}function askUnseat(id){var p=seatOf(id);if(!p)return;seatAsk={kind:"unseat",a:p};renderModalContent(true);}function confirmUnseat(){var a=seatAsk&&seatAsk.a;if(!a)return;seatAsk=null;selectedSeat=null;renderModalContent(true);sendTracked({type:"unseat-player",playerId:a.id,tableNum:a.tableNum,seatNum:a.seatNum}).then(function(){renderModalContent(true);});}function startSwap(id){var p=seatOf(id);if(!p)return;moveTarget=null;seatAsk=null;swapFrom={id:id,name:p.name};showBanner("Swapping "+p.name+" \u2014 tap the other player");closeModal();renderTableMap();}function pickSwap(seatNum){if(!swapFrom)return;var tm=lastState.tournament.tableMap||[],b=null;for(var i=0;i<tm.length;i++)if(tm[i].num===modalTable)for(var j=0;j<tm[i].players.length;j++)if(tm[i].players[j].seatNum===seatNum)b=seatOf(tm[i].players[j].id);if(!b||b.id===swapFrom.id)return;var a=seatOf(swapFrom.id);if(!a){showToast("Seats changed \u2014 refresh and try again","error");cancelMove();closeModal();return;}seatAsk={kind:"swap",a:a,b:b};selectedSeat=seatNum;renderModalContent(true);}function confirmSwap(){var q=seatAsk;if(!q||q.kind!=="swap")return;cancelMove();closeModal();sendTracked({type:"swap-seats",aId:q.a.id,bId:q.b.id,aSeat:{tableNum:q.a.tableNum,seatNum:q.a.seatNum},bSeat:{tableNum:q.b.tableNum,seatNum:q.b.seatNum}});}function cancelAsk(){seatAsk=null;selectedSeat=null;renderModalContent(true);}function askPanel(){var q=seatAsk;var at=function(p){return p.name+" (T"+p.tableNum+" S"+p.seatNum+")";};var text=q.kind==="swap"?"Swap "+at(q.a)+" \u2194 "+at(q.b)+"?":"Unseat "+at(q.a)+"? They go to Awaiting seats.";return \'<div class="seat-ask" onclick="event.stopPropagation()"><div>\'+text+\'</div><div class="seat-actions-m"><button class="sa-btn sa-cancel" onclick="cancelAsk()">Cancel</button><button class="sa-btn sa-move" onclick="\'+(q.kind==="swap"?"confirmSwap()":"confirmUnseat()")+\'">Confirm</button></div></div>\';}function setMode(m){sendAction({type:"set-seating-mode",mode:m}).then(function(){showToast("Seating: "+m.toUpperCase());});}function openTablePicker(){if(!lastState||!lastState.tournament)return;var tm=lastState.tournament.tableMap||[];var open={};for(var i=0;i<tm.length;i++)open[tm[i].num]=true;var te=lastState.tablesElsewhere||{};var h=\'<div style="padding:8px"><div style="font-size:13px;color:#5F5E5A;margin-bottom:12px">Tap a table number to open it</div><div style="display:flex;flex-wrap:wrap;gap:8px">\';for(var n=1;n<=15;n++){if(open[n]){h+=\'<div style="padding:10px 14px;border-radius:8px;background:#F1EFE8;border:1px solid #D3D1C7;color:#888780;font-size:13px;min-height:44px;display:flex;align-items:center">\'+n+" · open</div>";}else if(te[n]){h+=\'<div style="padding:10px 14px;border-radius:8px;background:#FBEAEA;border:1px solid #E5B9B9;color:#8A3B3B;font-size:12px;min-height:44px;display:flex;align-items:center">\'+n+" · in use: "+te[n]+"</div>";}else{h+=\'<button style="padding:10px 14px;border-radius:8px;background:#2E7D46;border:1px solid #2E7D46;color:#FFFFFF;font-size:13px;font-weight:700;cursor:pointer;min-height:44px" onclick="confirmOpenTable(\'+n+\')">\'+n+"</button>";}}h+="</div></div>";document.getElementById("modal-title").textContent="Open Table";document.getElementById("modal-content").innerHTML=h;document.getElementById("modal").className="modal-bg show";var ctb=document.getElementById("ct-btn");if(ctb)ctb.style.display="none";var btb=document.getElementById("bt-btn");if(btb)btb.style.display="none";}function confirmOpenTable(n){sendAction({type:"open-table",tableNum:n}).then(function(){showToast("Table "+n+" opened");closeModal();renderTableMap();});}function countryFlag(cc){if(!cc)return"";try{return String.fromCodePoint.apply(null,cc.toUpperCase().split("").filter(Boolean).map(function(c){return 0x1F1E6+c.charCodeAt(0)-65;}));}catch(e){return"";}}function renderServerLog(log){if(!log||!log.length)return;document.getElementById("rl-count").textContent=log.length;var html="";for(var i=0;i<log.length;i++){var r=log[i];var ts=r.ts?new Date(r.ts):new Date();var timeStr=pad2(ts.getHours())+":"+pad2(ts.getMinutes())+":"+pad2(ts.getSeconds());var seatStr=r.tableNum?"T"+r.tableNum+" S"+r.seatNum:"...";html+="<div class=rl-row"+(r.isDup?" dup-row":"")+">";html+="<span class=rl-num>"+(log.length-i)+"</span>";html+="<span class=rl-name>"+r.name+(r.country?" "+countryFlag(r.country):"")+"</span>";html+="<span class=rl-seat>"+seatStr+"</span>";html+="<span class=rl-time>"+timeStr+"</span>";html+="</div>";}document.getElementById("rl-list").innerHTML=html;}function breakTable(){if(!modalTable||!lastState||!lastState.tournament)return;var tm=lastState.tournament.tableMap||[];var tbl=null;for(var i=0;i<tm.length;i++)if(tm[i].num===modalTable){tbl=tm[i];break;}if(!tbl||tbl.players.length===0){alert("Table "+modalTable+" is empty.");return;}var lk=lastState.tournament.seatLocks||{};var players=[];for(var i=0;i<tm.length;i++)for(var j=0;j<tm[i].players.length;j++)players.push({id:tm[i].players[j].id,name:tm[i].players[j].name,country:tm[i].players[j].country,tableNum:tm[i].num,seatNum:tm[i].players[j].seatNum});var tableNumbers=tm.map(function(x){return x.num;});var result=computeBreakAssignments({closingTable:modalTable,players:players,tableNumbers:tableNumbers,seatsPerTable:tbl.capacity,seatLocks:lk});if(!result.ok){showBreakRefused(modalTable,result);return;}window._breakData={stage:"preview",closingTable:modalTable,assignments:result.assignments};renderBreakPreview();}function showBreakRefused(n,result){window._breakData={stage:"refused",closingTable:n};document.getElementById("modal-content").innerHTML="<div class=brk-wrap><div class=brk-sub style=color:#A32D2D;font-size:15px;font-weight:600>"+breakRefusalText(n,result)+".</div><div class=brk-btns><button class=brk-cancel onclick=closeModal()>Close</button></div></div>";document.getElementById("modal-title").textContent="Break Table "+n;var ctb=document.getElementById("ct-btn");if(ctb)ctb.style.display="none";var btb=document.getElementById("bt-btn");if(btb)btb.style.display="none";}function renderBreakPreview(){var bd=window._breakData;if(!bd)return;var done=bd.stage==="done";var rows="";for(var i=0;i<bd.assignments.length;i++){var a=bd.assignments[i];rows+="<tr><td class=brk-n>"+a.name+(a.country?" "+countryFlag(a.country):"")+"</td><td class=brk-f>T"+a.fromTable+" S"+a.fromSeat+"</td><td class=brk-a>\u2192</td><td class=brk-t>T"+a.tableNum+" S"+a.seatNum+"</td></tr>";}var title=done?"\u2713 Table "+bd.closingTable+" Broken":"\u2702 Break Table "+bd.closingTable+"?";var sub=bd.assignments.length+" player"+(bd.assignments.length!==1?"s":"")+" "+(done?"reassigned":"to be reassigned");var btns=done?"<div class=brk-btns><button class=brk-ok onclick=closeModal()>Done</button></div>":"<div class=brk-btns><button class=brk-cancel onclick=closeModal()>Cancel</button><button class=brk-ok onclick=confirmBreakTable()>\u2713 Confirm</button></div>";document.getElementById("modal-content").innerHTML="<div class=brk-wrap><div class=brk-title"+(done?" style=color:#2E7D46":"")+">"+title+"</div><div class=brk-sub>"+sub+"</div><table class=brk-tbl><tr><th>Player</th><th class=brk-hf>From</th><th></th><th class=brk-ht>To</th></tr>"+rows+"</table>"+btns+"</div>";document.getElementById("modal-title").textContent="Break Table "+bd.closingTable;var ctb=document.getElementById("ct-btn");if(ctb)ctb.style.display="none";var btb=document.getElementById("bt-btn");if(btb)btb.style.display="none";}function confirmBreakTable(){var bd=window._breakData;if(!bd)return;var assList=bd.assignments.map(function(a){return{playerId:a.playerId,tableNum:a.tableNum,seatNum:a.seatNum};});if(bd.stage==="sending")return;bd.stage="sending";sendTracked({type:"close-table-confirm",closingTable:bd.closingTable,assignments:assList}).then(function(res){if(window._breakData!==bd)return;if(res&&res.ok&&res.text.indexOf("seats changed")<0){bd.stage="done";renderBreakPreview();}else closeModal();},function(){bd.stage="preview";});}function bustPlayer(id,name){if(!confirm("Bust "+name+"?"))return;var e0=eventId;sendAction({type:"bust-player",playerId:id}).then(function(){setBustToast(name+" busted","error",2500);closeModal();setTimeout(function(){var q=++pollSeq;fetch("/api/state?event="+encodeURIComponent(e0)).then(function(r){return r.json();}).then(function(data){if(!data.tournament||e0!==eventId)return;if(q>appliedSeq){appliedSeq=q;lastState=data;}var bp=(data.tournament&&data.tournament.bustedPositions)||{};var info=bp[name];if(info)showBustToast(name,info.position,lookupBustPayout(info.position,data));});},800);});}function bustRandom(){var e0=eventId;var before={};if(lastState&&lastState.tournament){var tm0=lastState.tournament.tableMap||[];for(var i=0;i<tm0.length;i++)for(var j=0;j<tm0[i].players.length;j++)before[tm0[i].players[j].name]=true;var uns0=lastState.tournament.unseated||[];for(var k=0;k<uns0.length;k++)before[uns0[k].name]=true;}sendAction({type:"bust-random"}).then(function(){setBustToast("Busting a player...","warn",2500);setTimeout(function(){var q=++pollSeq;fetch("/api/state?event="+encodeURIComponent(e0)).then(function(r){return r.json();}).then(function(data){if(!data.tournament||e0!==eventId)return;if(q>appliedSeq){appliedSeq=q;lastState=data;}var after={};var tm1=(data.tournament&&data.tournament.tableMap)||[];for(var i=0;i<tm1.length;i++)for(var j=0;j<tm1[i].players.length;j++)after[tm1[i].players[j].name]=true;var uns1=(data.tournament&&data.tournament.unseated)||[];for(var k=0;k<uns1.length;k++)after[uns1[k].name]=true;var missing=[];for(var n in before){if(!after[n])missing.push(n);}if(missing.length===1){var bp=(data.tournament&&data.tournament.bustedPositions)||{};var info=bp[missing[0]];if(info)showBustToast(missing[0],info.position,lookupBustPayout(info.position,data));}});},800);});}function startMove(id,name){swapFrom=null;seatAsk=null;moveTarget={id:id,name:name};document.getElementById("move-banner").style.display="flex";document.getElementById("move-banner-text").textContent="Moving "+name+" — tap destination table";closeModal();renderTableMap();}function cancelMove(){swapFrom=null;seatAsk=null;moveTarget=null;document.getElementById("move-banner").style.display="none";selectedSeat=null;renderTableMap();}function moveTo(tNum,sNum){if(!moveTarget)return;var aType=moveTarget.isAssign?"assign-seat":"move-player";sendTracked({type:aType,playerId:moveTarget.id,tableNum:tNum,seatNum:sNum}).then(function(){moveTarget=null;document.getElementById("move-banner").style.display="none";closeModal();renderTableMap();});}function lockSeat(tNum,sNum,lockType){sendAction({type:"set-seat-lock",tableNum:tNum,seatNum:sNum,lockType:lockType}).then(function(){showToast(lockType==="none"?"Unlocked":"Locked: "+lockType);renderModalContent(true);});}function openTableModal(num){modalTable=num;selectedSeat=null;seatAsk=null;closeTableMode=null;document.getElementById("modal-title").textContent="Table "+num+(moveTarget?" — tap empty seat":swapFrom?" — tap the other player":"");document.getElementById("modal").className="modal-bg show";var ctb=document.getElementById("ct-btn");if(ctb)ctb.style.display=moveTarget||swapFrom?"none":"block";var btb=document.getElementById("bt-btn");if(btb)btb.style.display=moveTarget||swapFrom?"none":"block";renderModalContent();}function closeModal(){seatAsk=null;document.getElementById("modal").className="modal-bg";modalTable=null;selectedSeat=null;closeTableMode=null;window._breakData=null;var ctb=document.getElementById("ct-btn");if(ctb)ctb.style.display="none";var btb=document.getElementById("bt-btn");if(btb)btb.style.display="none";}function toggleSeat(seatNum){seatAsk=null;selectedSeat=selectedSeat===seatNum?null:seatNum;renderModalContent(true);}function getLock(tNum,sNum){if(!lastState||!lastState.tournament)return null;var lk=(lastState.tournament.seatLocks||{})[tNum+"-"+sNum];return lk||null;}function lockBadge(lk){if(lk==="move")return\'<span class="lock-badge lm">MOVE</span>\';if(lk==="reg")return\'<span class="lock-badge lr">REG</span>\';if(lk==="all")return\'<span class="lock-badge la">ALL</span>\';return"";}function fmtChipN(n){return String(n).replace(/\\B(?=(\\d{3})+(?!\\d))/g,",");}function findFloorPlayer(id){if(!lastState||!lastState.tournament)return null;var tm=lastState.tournament.tableMap||[];for(var i=0;i<tm.length;i++){for(var j=0;j<tm[i].players.length;j++){if(tm[i].players[j].id===id)return tm[i].players[j];}}var uns=lastState.tournament.unseated||[];for(var k=0;k<uns.length;k++){if(uns[k].id===id)return uns[k];}return null;}function chipProgressHTML(players){var n=0;for(var i=0;i<players.length;i++){if((players[i].chipCount||0)>0)n++;}var pct=players.length?Math.round(n/players.length*100):0;var done=n===players.length&&n>0;return \'<div class="chip-prog"><span>Stacks entered: <b>\'+n+\'/\'+players.length+\'</b></span><span class="chip-prog-bar"><span class="chip-prog-fill\'+(done?\' done\':\'\')+\'" style="width:\'+pct+\'%"></span></span></div>\';}function openChipModal(id){var p=findFloorPlayer(id);if(!p){showToast("Player not found - already busted?","warn");return;}window._chipData={id:id,name:p.name,stage:"entry",val:null,warns:[],err:""};document.getElementById("chip-modal").className="modal-bg show";renderChipModal();setTimeout(function(){var el=document.getElementById("chip-input");if(el)el.focus();},60);}function closeChipModal(){window._chipData=null;document.getElementById("chip-modal").className="modal-bg";}function renderChipModal(){var cd=window._chipData;if(!cd)return;var p=findFloorPlayer(cd.id);var cur=p&&p.chipCount>0?p.chipCount:0;var h=\'<div class="brk-wrap"><div class="brk-title">\'+cd.name+\'</div>\';if(cd.stage==="entry"){h+=\'<div class="brk-sub">\'+(cur>0?\'Current stack: <b>\'+fmtChipN(cur)+\'</b>\':\'No stack entered yet\')+\'</div>\';h+=\'<input id="chip-input" class="chip-input" type="text" inputmode="numeric" pattern="[0-9]*" autocomplete="off" placeholder="Chip count" value="\'+(cd.raw!=null?cd.raw:(cur>0?cur:\'\'))+\'" onkeydown="if(event.key===\\\'Enter\\\')chipReview()">\';if(cd.err)h+=\'<div class="chip-err">\'+cd.err+\'</div>\';h+=\'<div class="brk-btns">\'+(cur>0?\'<button class="brk-cancel" onclick="chipClear()">Clear</button>\':\'\')+\'<button class="brk-cancel" onclick="closeChipModal()">Cancel</button><button class="brk-ok" onclick="chipReview()">Review</button></div>\';}else{h+=\'<div class="brk-sub">Set stack to</div><div class="chip-big">\'+fmtChipN(cd.val)+\'</div>\';if(cur>0)h+=\'<div class="brk-sub">was \'+fmtChipN(cur)+\'</div>\';for(var i=0;i<cd.warns.length;i++)h+=\'<div class="chip-warn">\'+cd.warns[i]+\'</div>\';h+=\'<div class="brk-btns"><button class="brk-cancel" onclick="chipBack()">Edit</button><button class="brk-ok" onclick="chipConfirm()">\'+(cd.warns.length?\'Yes, correct\':\'Confirm\')+\'</button></div>\';}h+=\'</div>\';document.getElementById("chip-modal-content").innerHTML=h;}function chipReview(){var cd=window._chipData;if(!cd)return;var el=document.getElementById("chip-input");var raw=el?el.value:"";cd.raw=raw;var clean=String(raw).replace(/[,\\s]/g,"");if(clean===""){cd.err="Enter a chip count";renderChipModal();return;}if(!/^[0-9]+$/.test(clean)){cd.err="Numbers only";renderChipModal();return;}var n=parseInt(clean,10);if(n<=0){cd.err="Chip count must be more than 0. Use Clear to remove a stack.";renderChipModal();return;}var t=lastState&&lastState.tournament?lastState.tournament:{};var warns=[];var total=t.chipsInPlay||0;if(total>0&&n>total)warns.push("Bigger than ALL chips in play ("+fmtChipN(total)+"). Check for an extra zero.");var bb=lastState&&lastState.clock?lastState.clock.bb:0;if(bb>0&&n<bb)warns.push("Less than one big blind ("+fmtChipN(bb)+").");cd.err="";cd.val=n;cd.warns=warns;cd.stage="confirm";renderChipModal();}function chipBack(){var cd=window._chipData;if(!cd)return;cd.stage="entry";renderChipModal();setTimeout(function(){var el=document.getElementById("chip-input");if(el)el.focus();},60);}function chipSend(id,name,val,msg){sendAction({type:"update-chip-count",playerId:id,chipCount:val}).then(function(){closeChipModal();selectedSeat=null;showToast(msg,"warn");setTimeout(poll,600);});}function chipConfirm(){var cd=window._chipData;if(!cd||!cd.val)return;chipSend(cd.id,cd.name,cd.val,cd.name+": "+fmtChipN(cd.val));}function chipClear(){var cd=window._chipData;if(!cd)return;chipSend(cd.id,cd.name,0,cd.name+": stack cleared");}function chipBadge(p){var c=p.chipCount||0;return c>0?\'<span class="chip-badge">\'+fmtChipN(c)+\'</span>\':\'<span class="chip-badge none">no stack</span>\';}var rosterSort="name",rosterQ="",rosterLast="";function rsEsc(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}function buildRoster(t){var list=[],have={},i,j;var tm=t.tableMap||[];for(i=0;i<tm.length;i++){for(j=0;j<tm[i].players.length;j++){var p=tm[i].players[j];list.push({name:p.name,country:p.country||null,st:"active",table:tm[i].num,seat:p.seatNum});have[p.name]=1;}}var uns=t.unseated||[];for(i=0;i<uns.length;i++){list.push({name:uns[i].name,country:uns[i].country||null,st:"wait"});have[uns[i].name]=1;}var bp=t.bustedPositions||{},bc=t.bustedCountries||{};for(var n in bp){if(have[n]||bp[n]==null)continue;list.push({name:n,country:bc[n]||null,st:"bust",pos:bp[n].position});}return list;}function rsCmpName(a,b){var x=a.name.toLowerCase(),y=b.name.toLowerCase();return x<y?-1:x>y?1:0;}function rsRow(r,byTable){var st;if(r.st==="active")st=\'<span class="rs-st">\'+(byTable?"":"Table "+r.table+" &middot; ")+"Seat "+r.seat+"</span>";else if(r.st==="wait")st=\'<span class="rs-st wait">Awaiting seat</span>\';else st=\'<span class="rs-st bust">Busted (\'+ordinal(r.pos)+")</span>";return \'<div class="rs-row"><span class="rs-name">\'+rsEsc(r.name)+(r.country?" "+countryFlag(r.country):"")+"</span>"+st+"</div>";}function renderRoster(){var box=document.getElementById("roster-list");if(!box||!lastState||!lastState.tournament)return;var all=buildRoster(lastState.tournament);var ql=rosterQ.toLowerCase();var list=[];for(var i=0;i<all.length;i++){if(!ql||all[i].name.toLowerCase().indexOf(ql)>=0)list.push(all[i]);}var h="";if(rosterSort==="name"){list.sort(rsCmpName);for(i=0;i<list.length;i++)h+=rsRow(list[i],false);}else{var act=[],wait=[],bust=[];for(i=0;i<list.length;i++){var r=list[i];if(r.st==="active")act.push(r);else if(r.st==="wait")wait.push(r);else bust.push(r);}act.sort(function(a,b){return a.table!==b.table?a.table-b.table:a.seat-b.seat;});wait.sort(rsCmpName);bust.sort(function(a,b){return a.pos!==b.pos?a.pos-b.pos:rsCmpName(a,b);});var cur=null;for(i=0;i<act.length;i++){if(act[i].table!==cur){cur=act[i].table;h+=\'<div class="rs-grp">Table \'+cur+"</div>";}h+=rsRow(act[i],true);}if(wait.length){h+=\'<div class="rs-grp">Awaiting seat</div>\';for(i=0;i<wait.length;i++)h+=rsRow(wait[i],true);}if(bust.length){h+=\'<div class="rs-grp">Busted</div>\';for(i=0;i<bust.length;i++)h+=rsRow(bust[i],true);}}if(!h)h=\'<div class="rs-empty">\'+(all.length?"No matches":"No players yet")+"</div>";var cnt=ql?"showing "+list.length+" of "+all.length:all.length+" player"+(all.length===1?"":"s");var sig=rosterSort+"|"+cnt+"|"+h;if(sig===rosterLast)return;rosterLast=sig;document.getElementById("roster-count").textContent=cnt;box.innerHTML=h;}function setRosterSort(k){rosterSort=k;document.getElementById("rs-by-name").className="rs-sortbtn"+(k==="name"?" on":"");document.getElementById("rs-by-table").className="rs-sortbtn"+(k==="table"?" on":"");renderRoster();}function rosterSearch(v){rosterQ=v||"";renderRoster();}function goPage(i){var pg=document.getElementById("pager");pg.scrollTo({left:i*pg.clientWidth,behavior:"smooth"});}function initPager(){var pg=document.getElementById("pager");if(!pg)return;pg.addEventListener("scroll",function(){var idx=Math.round(pg.scrollLeft/(pg.clientWidth||1));document.getElementById("pgd0").className="pg-dot"+(idx===0?" on":"");document.getElementById("pgd1").className="pg-dot"+(idx===1?" on":"");document.getElementById("pgd2").className="pg-dot"+(idx===2?" on":"");if(idx===2&&window._pgIdx!==2)centerStructure();window._pgIdx=idx;},{passive:true});}initPager();var structSig="",structIdx=-1;function centerStructure(){var pg=document.getElementById("pg2");var row=document.getElementById("st-cur");if(!pg||!row)return;pg.scrollTop=Math.max(0,row.offsetTop-(pg.clientHeight-row.offsetHeight)/2);}function renderStructure(d){var box=document.getElementById("struct-list");var rows=d.structureRows;if(!box||!rows)return;var idx=d.currentLevelIdx||0;var sig=idx+"|";for(var i=0;i<rows.length;i++)sig+=rows[i].text+";";if(sig===structSig)return;var moved=idx!==structIdx;structSig=sig;structIdx=idx;var h="";for(i=0;i<rows.length;i++){var cls="st-row"+(rows[i].isBreak?" brk":"")+(i<idx?" past":"")+(i===idx?" cur":"");h+=\'<div class="\'+cls+\'"\'+(i===idx?\' id="st-cur"\':"")+"><span>"+rsEsc(rows[i].text)+"</span>"+(i===idx?\'<span class="st-now">NOW</span>\':"")+"</div>";}box.innerHTML=h;if(moved)centerStructure();}function satBubbleTag(pos){var s=lastState&&lastState.tournament&&lastState.tournament.satellite;return s&&s.bubblePos&&pos===s.bubblePos?" (bubble)":"";}function satSeatTag(pos){var s=lastState&&lastState.tournament&&lastState.tournament.satellite;return s&&pos<=s.seats?" · Seat":"";}function satRow(left,right,color){return \'<div class="cb-row"><span class="cb-row-name"\'+(color?\' style="color:\'+color+\'"\':\'\')+\'>\'+left+\'</span><span class="cb-row-meta" style="color:#2E7D46;font-weight:700">\'+right+\'</span></div>\';}function renderSatPayouts(el,t){var s=t.satellite;var bl=bustedList();var act=activeListForCorrect();var names=[];var i;if(t.active>0&&t.active<=s.seats){for(i=0;i<act.length;i++)names.push(act[i].name);}for(i=0;i<bl.length;i++){if(bl[i].position<=s.seats)names.push(bl[i].name);}var h=\'<div style="padding:10px 16px;font-size:13px;color:#5F5E5A;border-bottom:1px solid #D3D1C7">Pool \'+currency(s.pool)+\' · \'+s.seats+\' seat\'+(s.seats===1?\'\':\'s\')+\' x \'+currency(s.seatValue)+(s.overlay>0?\' · Overlay \'+currency(s.overlay)+\' (SPC-funded)\':\'\')+(s.leftover>0?\' · Leftover \'+currency(s.leftover)+\' to bubble\':\'\')+\'</div>\';h+=satRow(s.seats+\' seat\'+(s.seats===1?\'\':\'s\')+\' awarded\',\'Seat\');if(names.length){for(i=0;i<names.length;i++)h+=satRow(\'&nbsp;&nbsp;\'+names[i],\'Seat\',\'#2C2C2A\');}else{h+=\'<div class="cb-empty">\'+t.active+\' players remaining, seats awarded when \'+s.seats+\' remain</div>\';}if(s.bubblePos){var bn=null;for(i=0;i<bl.length;i++){if(bl[i].position===s.bubblePos){bn=bl[i].name;break;}}h+=satRow(ordinal(s.bubblePos)+\' (bubble) · \'+(bn?bn:\'Not yet determined\'),currency(s.leftover),bn?\'#2C2C2A\':\'#888780\');}el.innerHTML=h;}function renderModalContent(force){if(closeTableMode)return;if(window._breakData)return;if(selectedSeat&&!force)return;if(!modalTable||!lastState||!lastState.tournament)return;var tm=lastState.tournament.tableMap||[];var t=null;for(var i=0;i<tm.length;i++)if(tm[i].num===modalTable){t=tm[i];break;}if(!t)return;var cap=t.capacity||9;var h=chipProgressHTML(t.players)+\'<div class="seat-list">\';for(var s=1;s<=cap;s++){var p=null;for(var j=0;j<t.players.length;j++)if(t.players[j].seatNum===s){p=t.players[j];break;}var lk=getLock(modalTable,s);var isSel=selectedSeat===s;if(p){var cls="seat-row-m"+(isSel?" selected-seat":"")+(lk?" locked-seat":"");h+=\'<div class="\'+cls+\'" onclick="\'+(swapFrom?"pickSwap":"toggleSeat")+\'(\'+s+\')">\';h+=\'<div class="seat-top"><span class="seat-n-m">\'+s+\'</span><span class="seat-name-m">\'+p.name+\'</span><span class="seat-right-m">\'+chipBadge(p)+lockBadge(lk)+(p.country?\'<span class="seat-flag-m">\'+countryFlag(p.country)+\'</span>\':"")+\'</span></div>\';if(seatAsk&&seatAsk.kind==="swap"&&seatAsk.b.id===p.id){h+=askPanel();}else if(isSel&&!moveTarget&&!swapFrom){if(seatAsk&&seatAsk.a.id===p.id){h+=askPanel();}else{h+=\'<div class="seat-actions-m"><button class="sa-btn sa-chips" onclick="event.stopPropagation();openChipModal(\\\'\'+p.id+"\')\\">Chips</button>"+\'<button class="sa-btn sa-bust" onclick="event.stopPropagation();bustPlayer(\\\'\'+p.id+"\',\'"+p.name.replace(/\'/g,"")+"\')\\">Bust out</button>"+\'<button class="sa-btn sa-move" onclick="event.stopPropagation();startMove(\\\'\'+p.id+"\',\'"+p.name.replace(/\'/g,"")+"\')\\">Move</button>"+\'<button class="sa-btn sa-plain" onclick="event.stopPropagation();askUnseat(\\\'\'+p.id+"\')\\">Unseat</button>"+\'<button class="sa-btn sa-plain" onclick="event.stopPropagation();startSwap(\\\'\'+p.id+"\')\\">Swap with\u2026</button></div>";h+=lockBtns(modalTable,s);}}h+="</div>";}else{var isDest=moveTarget!==null;var isMoveLocked=lk==="move"||lk==="all";var cls="seat-row-m empty-seat"+(isDest&&!isMoveLocked?" dest-seat":"")+(isSel?" selected-seat":"")+(lk?" locked-seat":"");h+=\'<div class="\'+cls+\'"\'+(isDest&&!isMoveLocked?\' onclick="moveTo(\'+modalTable+","+s+\')"\':\' onclick="toggleSeat(\'+s+\')"\')+">";h+=\'<div class="seat-top"><span class="seat-n-m empty">\'+s+\'</span><span class="seat-empty-m">\'+(isDest?(isMoveLocked?"Locked":"Tap to move here"):"Empty")+\'</span><span class="seat-right-m">\'+lockBadge(lk)+\'</span></div>\';if(isSel&&!isDest){h+=lockBtns(modalTable,s);}h+="</div>";}}h+="</div>";document.getElementById("modal-content").innerHTML=h;}function renderTableMap(){if(!lastState||!lastState.tournament){document.getElementById("table-map").innerHTML="";return;}var tm=lastState.tournament.tableMap||[];if(!tm.length){document.getElementById("table-map").innerHTML="";return;}var maxCount=0;for(var i=0;i<tm.length;i++)if(tm[i].count>maxCount)maxCount=tm[i].count;document.getElementById("table-map").innerHTML=tm.map(function(t){var pct=t.capacity>0?Math.round(t.count/t.capacity*100):0;var isFull=t.count>=t.capacity;var fc=isFull?"full":pct>=78?"near":"";var isDest=moveTarget&&t.count<t.capacity;var isShort=(maxCount-t.count)>=2;return\'<div class="table-card\'+(isShort?" short":"")+(isDest?" dest":"")+\'" onclick="openTableModal(\'+t.num+\')"><div class="table-num">T\'+t.num+\'</div><div class="table-count">\'+t.count+"/"+t.capacity+\'</div><div class="table-bar"><div class="table-bar-fill \'+fc+\'" style="width:\'+pct+\'%"></div></div></div>\';}).join("");}function updateClock(d){var nx=document.getElementById("cl-next");nx.textContent=d.nextText?("Next: "+d.nextText):"";var t=d.secs<=60?"danger":d.secs<=300?"warn":"";document.getElementById("cl-time").className="clock-time"+(t?" "+t:"");document.getElementById("cl-time").textContent=fmt(d.secs);document.getElementById("cl-level").textContent=d.isBreak?"BREAK":("LEVEL "+(d.level||"-"));document.getElementById("ev-name").textContent=d.eventName||"-";clockRunning=d.running;var pp=document.getElementById("pp-btn");pp.textContent=clockRunning?"Pause":"Start";pp.className="clk-btn play-pause"+(clockRunning?" running":"");if(!d.isBreak&&d.sb){document.getElementById("cl-blinds").innerHTML=\'<div class="blind-item"><div class="blind-lbl">SB</div><div class="blind-val">\'+chips(d.sb)+\'</div></div><div class="blind-item"><div class="blind-lbl">BB</div><div class="blind-val">\'+chips(d.bb)+\'</div></div>\'+(d.ante>0?\'<div class="blind-item"><div class="blind-lbl">Ante</div><div class="blind-val">\'+chips(d.ante)+\'</div></div>\':"");}else{document.getElementById("cl-blinds").innerHTML="";}}function renderSeatsOpen(d){var el=document.getElementById("cl-seats");var tm=d.tableMap||[];if(!tm.length){el.textContent="";return;}var total=0,locked=0;for(var i=0;i<tm.length;i++){var t=tm[i];var cap=t.capacity||9;var taken={};for(var j=0;j<t.players.length;j++)taken[t.players[j].seatNum]=true;total+=cap-t.players.length;for(var s=1;s<=cap;s++){if(taken[s])continue;var lk=(d.seatLocks||{})[t.num+"-"+s];if(lk==="move"||lk==="all")locked++;}}el.textContent="Seats Open: "+total+(locked>0?" ("+locked+" locked)":"");}function updateTournament(d){renderSeatsOpen(d);renderRoster();renderStructure(d);var cumE=(d.players||0)+(d.inheritedEntries||0);document.getElementById("st-players").textContent=(d.active||0)+(cumE>0?"/"+cumE:"");document.getElementById("st-tables").textContent=d.tables||"-";document.getElementById("st-entries").textContent=cumE||"-";document.getElementById("st-prize").textContent=d.prizePool>0?currency(d.prizePool):"-";var rbar=document.getElementById("reentry-bar");if(d.reentryUntil>0){rbar.style.display="flex";rbar.className="reentry-bar "+(d.reentryOpen?"open":"closed");document.getElementById("re-label").textContent=d.reentryOpen?"Re-entries OPEN":"Re-entries CLOSED";document.getElementById("re-desc").textContent=d.reentryDesc||"";}else{rbar.style.display="none";}var sm=d.seatingMode||"auto";var mAuto=document.getElementById("mode-auto");var mMan=document.getElementById("mode-manual");if(mAuto&&mMan){mAuto.className="seat-mode-btn"+(sm==="auto"?" active":"");mMan.className="seat-mode-btn"+(sm==="manual"?" active":"");}renderUnseated();renderTableMap();if(modalTable)renderModalContent();renderPayoutsModal();}function poll(){if(notLive){refreshNotLive();return;}if(!eventId){loadEvent();return;}var id=eventId;var my=++pollSeq;var ac=window.AbortController?new AbortController():null;var tm=setTimeout(function(){if(ac)ac.abort();},4000);fetch(evUrl(),{signal:ac?ac.signal:undefined}).then(function(r){clearTimeout(tm);if(r.status===404){if(id===eventId&&!notLive)showNotLive();return null;}return r.json();}).then(function(data){if(!data||id!==eventId||notLive||my<=appliedSeq)return;appliedSeq=my;lastState=data;if(data.tournament&&(data.tournament.eventShort||data.tournament.eventName))eventName=data.tournament.eventShort||data.tournament.eventName;document.getElementById("dot").className="conn-dot connected";hideLoading();if(data.tournament)setEvHeader(data.tournament.eventShort||data.tournament.eventName,data.tournament.eventColor);if(data.clock)updateClock(data.clock);if(data.tournament)updateTournament(data.tournament);}).catch(function(){document.getElementById("dot").className="conn-dot";});}poll();setInterval(poll,1500);</script><div class="shot-clock"><button class="shot-btn" id="shot-btn" onclick="toggleShotClock()">SHOT<br>CLOCK</button></div><div class="shot-overlay" id="shot-overlay" style="display:none" onclick="stopShotClock()"><div class="shot-display" id="shot-display">30</div></div></body></html>';
}


const COUNTER_CSS = '*{box-sizing:border-box;margin:0;padding:0}html,body{background:#06090a;color:#e4f0e8;font-family:-apple-system,BlinkMacSystemFont,sans-serif;height:100%;overflow-x:hidden}.reg-header{background:#08120a;border-bottom:1px solid #152018;padding:14px 20px;display:flex;align-items:center;justify-content:space-between;position:sticky;top:0;z-index:10}.reg-brand{font-size:14px;font-weight:700;letter-spacing:2px;color:#c8973a;text-transform:uppercase}.reg-dot{width:8px;height:8px;border-radius:50%;background:#e05a5a;transition:.3s}.reg-dot.on{background:#3dba6f}.reg-stats{display:flex;border-bottom:1px solid #152018}.rs{flex:1;padding:10px 8px;text-align:center;border-right:1px solid #152018}.rs:last-child{border-right:none}.rs-lbl{font-size:9px;letter-spacing:1.5px;text-transform:uppercase;color:rgba(255,255,255,.5);margin-bottom:2px;font-weight:600}.rs-val{font-size:18px;font-weight:700;color:#e4f0e8}.rs-val.green{color:#3dba6f}.reentry-strip{padding:8px 20px;font-size:11px;border-bottom:1px solid #152018;display:none;align-items:center;justify-content:space-between}.reentry-strip.open{display:flex;background:#0a1f0d}.reentry-strip.closed{display:flex;background:#1a0a0a}.re-lbl{font-weight:700}.reentry-strip.open .re-lbl{color:#3dba6f}.reentry-strip.closed .re-lbl{color:#e05a5a}.re-desc{color:rgba(255,255,255,.4);font-size:10px}.scan-area{padding:20px;max-width:600px;margin:0 auto}.scan-box{background:#060e09;border:2px solid #1a2e22;border-radius:12px;padding:18px 20px;margin-bottom:16px;transition:.15s}.scan-box:focus-within{border-color:#c8973a}.scan-label{font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7aaa82;margin-bottom:8px;font-weight:600}.scan-input{width:100%;background:transparent;border:none;outline:none;font-size:20px;color:#e8f0ea;caret-color:#c8973a;font-weight:500}.scan-input::placeholder{color:#2a4a35}.scan-hint{font-size:12px;color:#527a5c;margin-top:6px}.last-reg{background:#0b1610;border:1px solid #1a2e22;border-radius:12px;padding:16px 20px;margin-bottom:16px;display:none}.last-reg.show{display:block}.last-reg.dup{background:#1a1004;border-color:#2a1c06}.lr-name{font-size:22px;font-weight:700;color:#b2d4ba;margin-bottom:4px}.lr-seat{font-size:14px;color:#3dba6f;font-weight:600}.lr-seat.pending{color:#c8973a}.lr-badge{display:inline-block;padding:2px 8px;border-radius:4px;font-size:10px;font-weight:700;margin-left:8px}.lr-badge.dup{background:#1a0a0a;color:#c87a40;border:1px solid #3a2010}.lr-badge.reentry{background:#0d0816;color:#9b7bce;border:1px solid #2a1a40}.reg-log{background:#060e09;border:1px solid #1a2e22;border-radius:12px;overflow:hidden}.rl-hdr{padding:10px 16px;border-bottom:1px solid #1a2e22;display:flex;justify-content:space-between}.rl-title{font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#7aaa82;font-weight:600}.rl-count{font-size:12px;color:#7aaa82}.rl-list{max-height:400px;overflow-y:auto}.rl-row{display:flex;align-items:center;gap:10px;padding:9px 16px;border-bottom:1px solid #0e1a12}.rl-row:last-child{border-bottom:none}.rl-row.dup-row{background:#0f0c04}.rl-num{font-size:12px;color:#7aaa82;width:24px;text-align:right;font-weight:500}.rl-name{flex:1;font-size:14px;color:#b2d4ba;font-weight:500}.rl-seat{font-size:13px;color:#3dba6f;font-weight:600}.rl-time{font-size:11px;color:#7aaa82;font-weight:500}.rl-empty{padding:24px;text-align:center;color:#3a5a42;font-size:13px}.toast{z-index:2000;position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#3dba6f;color:#04080a;padding:10px 22px;border-radius:8px;font-size:14px;font-weight:600;opacity:0;transition:.3s;pointer-events:none;z-index:999}.toast.show{opacity:1}.toast.error{background:#e05a5a;color:#fff;top:64px;bottom:auto}.suggest-list{position:absolute;left:0;right:0;top:100%;background:#0b1610;border:1px solid #1a2e22;border-radius:0 0 10px 10px;max-height:200px;overflow-y:auto;z-index:20;display:none}.suggest-list.show{display:block}.suggest-item{padding:10px 16px;font-size:15px;color:#b2d4ba;cursor:pointer;border-bottom:1px solid #0e1a12}.suggest-item:active,.suggest-item:hover{background:#112016;color:#3dba6f}.suggest-id{font-size:11px;color:#527a5c;margin-left:8px}.member-sync-bar{padding:8px 20px;border-bottom:1px solid #152018;background:#0a0a18;display:flex;align-items:center;gap:10px}.member-count{font-size:11px;color:#7a7aaa;font-weight:500}.rl-search{display:flex;gap:8px;padding:8px 16px;border-bottom:1px solid #1a2e22}.rl-search-input{flex:1;min-width:0;background:#08120a;border:1px solid #1a2e22;border-radius:8px;outline:none;font-size:16px;color:#e8f0ea;padding:8px 12px}.rl-search-input:focus{border-color:#c8973a}.rl-search-clear{display:none;background:#0d1a0f;border:1px solid #1a2e22;border-radius:8px;color:#7aaa82;font-size:13px;padding:0 14px}.rl-search-clear.show{display:block}';
const COUNTER_CSS_NEW = `.undo-btn{flex:none;background:none;border:1px solid #6a3a2a;color:#e0a080;border-radius:6px;padding:6px 14px;font-size:13px;font-weight:700;cursor:pointer}
#lr-undo .undo-btn{margin-top:10px}
.undo-ask{position:fixed;left:12px;right:12px;bottom:80px;z-index:1500;background:#1a0e08;border:2px solid #c8763a;border-radius:12px;padding:16px 20px;font-size:17px;color:#e4f0e8;max-width:560px;margin:0 auto}
.undo-ask .ua-btns{display:flex;gap:10px;margin-top:12px}.undo-ask button{flex:1;min-height:44px;border-radius:8px;font-size:15px;font-weight:800;cursor:pointer}
.undo-ask .ua-yes{background:#c8473a;border:none;color:#fff}.undo-ask .ua-no{background:none;border:1px solid #355040;color:#b2d4ba}
.hdr{padding:16px 20px;border-bottom:1px solid #152018}
.hdr-big{font-size:28px;font-weight:800;letter-spacing:.5px;text-transform:uppercase;line-height:1.1}
.hdr-sub{font-size:14px;opacity:.85;margin-top:4px}
.hdr-strip{margin-top:8px;font-size:15px;font-weight:700;padding:5px 10px;border-radius:6px;background:rgba(0,0,0,.18);display:inline-block}
.hdr-strip.red{background:#7a1010;color:#fff}
.hdr-chips{margin-top:10px;display:flex;gap:8px;flex-wrap:wrap}
.hdr-chip{border:2px solid;border-radius:16px;padding:3px 10px;font-size:13px;font-weight:700}
.hdr-chip i{font-style:normal;font-weight:600;opacity:.8}
.now-reg{padding:12px 20px;font-size:16px;font-weight:800;text-align:center;letter-spacing:.5px;cursor:pointer}
.pick{background:#0b1610;border:2px solid #c8973a;border-radius:12px;padding:14px;margin-bottom:16px}
.pick-title{font-size:15px;font-weight:700;margin-bottom:10px}
.pick-btn{display:block;width:100%;text-align:left;padding:12px 14px;margin-bottom:8px;background:#08120a;border:1px solid #1a2e22;border-radius:8px;color:#e4f0e8;cursor:pointer}
.pick-btn.off{opacity:.35}
.pick-name{display:block;font-size:22px;font-weight:800;text-transform:uppercase}
.pick-sub{display:block;font-size:14px;color:#9ab8a2;margin-top:2px}
.pick-sub .late{color:#ff7070;font-weight:700}
.pick-sub .amber{color:#f0c040;font-weight:700}
.pick-cancel{width:100%;padding:10px;background:none;border:1px solid #3a4a40;color:#9ab8a2;border-radius:8px;font-size:14px}
.lr-event{display:inline-block;padding:3px 10px;border-radius:5px;color:#04080a;font-weight:800;font-size:13px;letter-spacing:.5px;margin-bottom:8px;text-transform:uppercase}
.lr-warn{margin-top:8px;padding:6px 10px;border-radius:6px;font-size:13px;font-weight:600}
.lr-warn.late{background:#4a1010;color:#ffb0b0;border:1px solid #e05a5a}
.lr-warn.else{background:#3a2a06;color:#f0c040;border:1px solid #c8973a}
.lr-badge.late{background:#4a1010;color:#ffb0b0;border:1px solid #e05a5a}
.rl-tabs{display:flex;overflow-x:auto;border-bottom:1px solid #1a2e22}
.rl-tab{flex:none;padding:8px 12px;background:none;border:0;border-bottom:3px solid transparent;color:#7aaa82;font-size:12px;font-weight:700}
.rl-tab.on{color:#e4f0e8;border-bottom-color:#e4f0e8 !important}
.rl-tag{flex:none;min-width:70px;text-align:center;padding:2px 6px;border-radius:4px;color:#04080a;font-size:11px;font-weight:800;text-transform:uppercase}
.sm-row{display:flex;gap:14px;align-items:center;padding:8px 14px;border-bottom:1px solid #152018;font-size:13px;color:#9ab8a2}
.sm-name{font-weight:800;color:#e4f0e8;min-width:90px;text-transform:uppercase}
.sm-mode{margin-left:auto;color:#3dba6f;font-weight:700}
`;
const COUNTER_BODY = `<div class="reg-header"><div class="reg-brand">SPC Registration</div><div class="reg-dot" id="dot"></div></div>
<div class="hdr" id="hdr"><div class="hdr-big">Connecting...</div></div>
<div class="now-reg" id="now-reg" style="display:none" onclick="this.style.display='none'"></div>
<div class="reg-stats" id="stats-one"><div class="rs"><div class="rs-lbl">Active</div><div class="rs-val" id="s-active">-</div></div><div class="rs"><div class="rs-lbl">Entries</div><div class="rs-val" id="s-entries">-</div></div><div class="rs"><div class="rs-lbl">Tables</div><div class="rs-val" id="s-tables">-</div></div><div class="rs"><div class="rs-lbl">Mode</div><div class="rs-val green" id="s-mode">-</div></div></div>
<div id="stats-multi" style="display:none"></div>
<div class="reentry-strip" id="re-strip"><span class="re-lbl" id="re-lbl2"></span><span class="re-desc" id="re-desc2"></span></div>
<div class="scan-area"><div class="member-sync-bar"><span class="member-count" id="member-count">Members: syncing...</span></div>
<div class="scan-box" style="position:relative"><div class="scan-label">Scan SPC card / boarding pass / type name + Enter</div><input class="scan-input" id="scan" placeholder="Ready to scan..." autocomplete="off" autocorrect="off" spellcheck="false"><div class="suggest-list" id="suggest-list"></div></div>
<div class="pick" id="pick" style="display:none"></div>
<div class="last-reg" id="last-reg"><div class="lr-event" id="lr-event"></div><div class="lr-name" id="lr-name"></div><div class="lr-seat" id="lr-seat"></div><div id="lr-warn"></div><div id="lr-undo"></div></div>
<div class="undo-ask" id="undo-ask" style="display:none"></div>
<div class="reg-log"><div class="rl-hdr"><span class="rl-title">Registrations</span><span class="rl-count" id="rl-count">0</span></div><div class="rl-tabs" id="rl-tabs"></div><div class="rl-search"><input class="rl-search-input" id="rl-search" type="search" placeholder="Search name (all events)..." autocomplete="off" autocorrect="off" autocapitalize="off" spellcheck="false"><button class="rl-search-clear" id="rl-search-clear" type="button">Clear</button></div><div class="rl-list" id="rl-list"><div class="rl-empty">No registrations yet</div></div></div></div>
<div class="toast" id="toast"></div>`;

/* The counter page's browser code is written as a real function so Node syntax-checks it on load; its source is injected
   (body only, so declarations stay global for COUNTER_SUGGEST_JS). Do not reference server-side names inside it. */
function counterClient() {
  /* Runs in the browser (injected as page source). Top-level var/function declarations are intentionally global:
     COUNTER_SUGGEST_JS (member suggestions) reads memberList, scanInput and calls doScan. */
  var events = [];            // live events from /api/events (with registration state)
  var states = {};            // eventId -> lite /api/state response
  var memberList = [];
  var serverOffset = 0;       // server clock minus this device's clock
  var pendingScan = null;     // {name, country, raw}: a scan waiting for the staff to choose an event
  var lastAcceptKey = null;
  var bannerTimer = null;
  var rlFilter = '';
  var rlTab = 'open';         // 'open' | 'all' | event id
  var rlSearchTimer = null;
  var scanInput = document.getElementById('scan');
  scanInput.focus();
  document.addEventListener('click', function(e) { if (e.target && e.target.id === 'rl-search') return; scanInput.focus(); });
  window.addEventListener('unhandledrejection', function(e) { e.preventDefault(); });

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function nowSrv() { return Date.now() + serverOffset; }
  function mmss(ms) { var s = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(s / 60) + ':' + pad2(s % 60); }
  function money(n) { return 'S$' + Math.round(n || 0).toLocaleString(); }
  function countryFlag(cc) {
    if (!cc) return '';
    try { return String.fromCodePoint.apply(null, cc.toUpperCase().split('').filter(Boolean).map(function(c) { return 0x1F1E6 + c.charCodeAt(0) - 65; })); } catch (e) { return ''; }
  }
  function parseQR(raw) {
    if (!raw || !raw.trim()) return null;
    var trimmed = raw.trim();
    var spcMatch = trimmed.match(/^(SPC-\d{5})(\/([A-Z]{2}))?$/i);
    if (spcMatch) {
      var mid = spcMatch[1].toUpperCase();
      var cc = spcMatch[3] ? spcMatch[3].toUpperCase() : null;
      for (var i = 0; i < memberList.length; i++) { if (memberList[i].member_id === mid) return { name: memberList[i].name, country: cc || memberList[i].country || null }; }
      return { unsynced: true, memberId: mid };
    }
    var parts = trimmed.split(';');
    if (parts.length >= 4) { var n = parts[3] ? parts[3].trim() : ''; if (n) return { name: n, country: null }; }
    if (trimmed) {
      var cc2 = null;
      for (var k = 0; k < memberList.length; k++) { if (memberList[k].name && memberList[k].name.toLowerCase() === trimmed.toLowerCase()) { cc2 = memberList[k].country || null; break; } }
      return { name: trimmed, country: cc2 };
    }
    return null;
  }
  function showToast(msg, type) {
    var t = document.getElementById('toast');
    t.textContent = msg;
    t.className = 'toast show' + (type ? ' ' + type : '');
    clearTimeout(window._toastT);
    window._toastT = setTimeout(function() { t.className = 'toast'; }, type === 'error' ? 5000 : 2500);
  }

  /* ---- which events accept registration right now (the server decides; this is display only) ---- */
  function evAccepting(e) { return !e.reg || e.reg.accepting; }
  function acceptingEvents() { return events.filter(evAccepting); }
  function evStatusText(e) {
    var r = e.reg; if (!r) return '';
    var now = nowSrv();
    if (r.state === 'lateGrace') return 'late reg grace' + (r.adviceEndsAt ? ' ' + mmss(r.adviceEndsAt - now) : '');
    if (r.state === 'lateOver') return 'late reg over';
    if (r.state === 'closingGrace') return 'closing ' + (r.graceEndsAt ? mmss(r.graceEndsAt - now) : '');
    if (r.state === 'open' && r.lateRegEndsAt && r.lateRegEndsAt - now <= 900000 && r.lateRegEndsAt - now > 0) return 'late reg ends ' + mmss(r.lateRegEndsAt - now);
    return '';
  }
  function evById(id) { for (var i = 0; i < events.length; i++) if (events[i].id === id) return events[i]; return null; }

  /* ---- header ---- */
  function renderHeader() {
    var h = document.getElementById('hdr');
    var acc = acceptingEvents();
    var html = '';
    h.style.background = '#2a2f2c'; h.style.color = '#e4f0e8';
    if (!events.length) {
      html = '<div class="hdr-big">No events live</div><div class="hdr-sub">Waiting for the desk</div>';
    } else if (!acc.length) {
      html = '<div class="hdr-big">Registration closed</div>' + events.map(function(e) {
        var r = e.reg; var why = !r ? '' : (r.status === 'closed' && r.closedAt ? 'closed' : 'not open');
        return '<div class="hdr-sub"><b>' + esc(e.short) + '</b> ' + esc(why) + '</div>';
      }).join('');
    } else if (acc.length === 1) {
      var e = acc[0];
      h.style.background = e.color || '#c8973a'; h.style.color = '#04080a';
      var st = evStatusText(e);
      var lateOver = e.reg && e.reg.state === 'lateOver';
      html = '<div class="hdr-big">' + esc(e.short) + ' · ' + money(e.buyin) + '</div>' + (st ? '<div class="hdr-strip' + (lateOver ? ' red' : '') + '">' + esc(st) + '</div>' : '');
    } else {
      h.style.background = '#16241b';
      html = '<div class="hdr-big">' + acc.length + ' events open: choose after scan</div><div class="hdr-chips">' + acc.map(function(e) {
        var st = evStatusText(e);
        return '<span class="hdr-chip" style="border-color:' + esc(e.color) + '">' + esc(e.short) + (st ? ' <i>' + esc(st) + '</i>' : '') + '</span>';
      }).join('') + '</div>';
    }
    h.innerHTML = html;
    document.getElementById('dot').className = 'reg-dot' + (events.length || lastOk ? ' on' : '');
  }
  var lastOk = false;

  function checkAcceptChange() {
    var acc = acceptingEvents();
    var key = acc.map(function(e) { return e.id; }).sort().join(',');
    if (lastAcceptKey !== null && key !== lastAcceptKey && acc.length > 0) {
      var b = document.getElementById('now-reg');
      var one = acc.length === 1;
      b.style.background = one ? (acc[0].color || '#c8973a') : '#16241b';
      b.style.color = one ? '#04080a' : '#e4f0e8';
      b.textContent = 'Now registering: ' + acc.map(function(e) { return e.short; }).join(' + ');
      b.style.display = 'block';
      clearTimeout(bannerTimer);
      bannerTimer = setTimeout(function() { b.style.display = 'none'; }, 10000);
    }
    if (!acc.length) document.getElementById('now-reg').style.display = 'none';
    lastAcceptKey = key;
  }

  /* ---- pick-after-scan (two or more events accepting) ---- */
  function renderPick() {
    var box = document.getElementById('pick');
    if (!pendingScan) { box.style.display = 'none'; box.innerHTML = ''; return; }
    box.style.display = 'block';
    var h = '<div class="pick-title">Register ' + esc(pendingScan.name) + (pendingScan.country ? ' ' + countryFlag(pendingScan.country) : '') + ' into:</div>';
    events.forEach(function(e) {
      var ok = evAccepting(e);
      var st = evStatusText(e);
      var late = e.reg && e.reg.state === 'lateOver';
      h += '<button class="pick-btn' + (ok ? '' : ' off') + '" ' + (ok ? '' : 'disabled ') + 'data-ev="' + esc(e.id) + '" style="border-left:10px solid ' + esc(e.color || '#888') + '"><span class="pick-name">' + esc(e.short) + '</span><span class="pick-sub">' + money(e.buyin) + (st ? ' · <span class="' + (late ? 'late' : 'amber') + '">' + esc(st) + '</span>' : '') + (ok ? '' : ' · closed') + '</span></button>';
    });
    h += '<button class="pick-cancel" id="pick-cancel">Cancel</button>';
    box.innerHTML = h;
    var btns = box.querySelectorAll('.pick-btn');
    for (var i = 0; i < btns.length; i++) btns[i].addEventListener('click', function(ev) { pickEvent(ev.currentTarget.getAttribute('data-ev')); });
    document.getElementById('pick-cancel').addEventListener('click', function() { pendingScan = null; renderPick(); scanInput.focus(); });
  }
  function pickEvent(id) {
    if (!pendingScan) return;
    var e = evById(id); if (!e || !evAccepting(e)) { showToast('That event is not accepting registrations', 'error'); renderPick(); return; }
    var p = pendingScan;
    registerInto(e, p.name, p.country, true);
  }

  /* ---- sending ---- */
  function sendAction(obj, evId) {
    if (!evId) { showToast('No event chosen', 'error'); return Promise.reject(new Error('no_event')); }
    var body = {}; for (var k in obj) body[k] = obj[k]; body.event = evId;
    var ac = window.AbortController ? new AbortController() : null;
    var tm = setTimeout(function() { if (ac) ac.abort(); }, 6000);
    return fetch('/api/action', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: ac ? ac.signal : undefined }).then(function(r) {
      clearTimeout(tm);
      if (r.ok) return r.json();
      return r.json().catch(function() { return {}; }).then(function(j) { showToast(j.message || 'Action refused', 'error'); setTimeout(poll, 100); throw new Error(j.error || 'refused'); });
    }, function(e) {
      clearTimeout(tm);
      showToast(e && e.name === 'AbortError' ? 'No response. Check Wi-Fi and the desk before retrying.' : 'Not sent. Check Wi-Fi and try again.', 'error');
      throw e;
    });
  }

  function doScan() {
    var raw = scanInput.value;
    if (!raw.trim()) return;
    document.getElementById('suggest-list').className = 'suggest-list';
    var parsed = parseQR(raw);
    if (!parsed) { showToast('Could not parse scan', 'error'); scanInput.value = ''; return; }
    if (parsed.unsynced) { showToast(parsed.memberId + ' not synced — please type player name manually', 'error'); scanInput.value = ''; return; }
    var acc = acceptingEvents();
    if (!acc.length) { showToast(events.length ? 'Registration closed' : 'No events live', 'error'); return; }   // nothing sent; the text stays for a retry
    if (acc.length === 1) {
      registerInto(acc[0], parsed.name, parsed.country, false, raw);
      scanInput.value = ''; scanInput.focus();
    } else {
      pendingScan = { name: parsed.name, country: parsed.country, raw: raw };
      scanInput.value = ''; scanInput.focus();
      renderPick();
    }
  }

  function registerInto(e, name, country, fromPick, raw) {
    sendAction({ type: 'register', name: name, country: country }, e.id).then(function(res) {
      if (fromPick) { pendingScan = null; renderPick(); }
      showResult(e, name, country, res || {});
      showToast((res && res.isDup) ? name + ' (DUPLICATE - registered anyway)' : name + ' registered');
      setTimeout(poll, 600);
    }, function() {
      if (!fromPick) { if (raw && !scanInput.value) scanInput.value = raw; scanInput.focus(); }   // refused: keep the text, and keep the pick card so staff can choose again
    });
  }

  /* ---- undo a registration (this entry only, by player id; the desk enforces the 15 minute limit and the bust rule) ---- */
  var UNDO_MS = 15 * 60000;
  var lastReg = null;       // {eventId, playerId, name, ts} for the last-registration card
  var undoAsk = null;       // {eventId, playerId, name}
  var undoWait = {};        // actionId -> {eventId, name, ts}: waiting for the desk's answer
  var undone = {};          // playerIds this page has already asked to undo
  function isActiveId(eventId, pid) {
    var t = states[eventId] && states[eventId].tournament; if (!t) return false;
    if ((t.unseated || []).some(function(u) { return u.id === pid; })) return true;
    return (t.tableMap || []).some(function(tb) { return (tb.players || []).some(function(p) { return p.id === pid; }); });
  }
  function canUndo(eventId, pid, ts) { return !!pid && !undone[pid] && nowSrv() - ts < UNDO_MS && isActiveId(eventId, pid); }
  function undoBtn(eventId, pid, name) { return '<button type="button" class="undo-btn" data-uev="' + esc(eventId) + '" data-upid="' + esc(pid) + '" data-uname="' + esc(name) + '">Undo</button>'; }
  function renderLastUndo() {
    var box = document.getElementById('lr-undo');
    var h = lastReg && canUndo(lastReg.eventId, lastReg.playerId, lastReg.ts) ? undoBtn(lastReg.eventId, lastReg.playerId, lastReg.name) : '';
    if (box.innerHTML !== h) box.innerHTML = h;
  }
  function renderUndoAsk() {
    var box = document.getElementById('undo-ask');
    var e = undoAsk && evById(undoAsk.eventId);
    if (!e) { undoAsk = null; box.style.display = 'none'; box.innerHTML = ''; return; }
    var h = 'Undo <b>' + esc(undoAsk.name) + '</b> in <b>' + esc(e.short) + '</b>? Remove the entry and refund ' + money(e.buyin) + '.<div class="ua-btns"><button type="button" class="ua-yes">Undo and refund</button><button type="button" class="ua-no">Keep</button></div>';
    box.style.display = 'block';
    if (box.getAttribute('data-h') === h && box.innerHTML) return;
    box.setAttribute('data-h', h); box.innerHTML = h;
    box.querySelector('.ua-yes').addEventListener('click', confirmUndo);
    box.querySelector('.ua-no').addEventListener('click', function() { undoAsk = null; renderUndoAsk(); scanInput.focus(); });
  }
  function confirmUndo() {
    var u = undoAsk; if (!u) return;
    undoAsk = null; renderUndoAsk();
    undone[u.playerId] = true; renderLastUndo(); renderLog();
    sendAction({ type: 'undo-registration', playerId: u.playerId }, u.eventId).then(function(res) {
      undoWait[res.actionId] = { eventId: u.eventId, playerId: u.playerId, ts: Date.now() };
      setTimeout(poll, 500);
    }, function() { delete undone[u.playerId]; });
    scanInput.focus();
  }
  function checkUndoResults() {
    Object.keys(undoWait).forEach(function(aid) {
      var w = undoWait[aid];
      var list = (states[w.eventId] && states[w.eventId].tournament && states[w.eventId].tournament.floorResults) || [];
      var r = list.filter(function(x) { return x.actionId === aid; })[0];
      if (r) {
        delete undoWait[aid];
        showToast(r.text, r.ok ? '' : 'error');
        if (!r.ok) delete undone[w.playerId];
        else if (lastReg && lastReg.playerId === w.playerId) { lastReg = null; document.getElementById('last-reg').className = 'last-reg'; }
      } else if (Date.now() - w.ts > 10000) {
        delete undoWait[aid]; delete undone[w.playerId];
        showToast('No answer from the desk. Check the list before refunding.', 'error');
      }
    });
  }
  document.addEventListener('click', function(ev) {
    var b = ev.target && ev.target.closest ? ev.target.closest('.undo-btn') : null;
    if (!b) return;
    undoAsk = { eventId: b.getAttribute('data-uev'), playerId: b.getAttribute('data-upid'), name: b.getAttribute('data-uname') };
    renderUndoAsk();
  });

  function showResult(e, name, country, res) {
    lastReg = res.playerId ? { eventId: e.id, playerId: res.playerId, name: name, ts: nowSrv() } : null;
    renderLastUndo();
    var lr = document.getElementById('last-reg');
    lr.className = 'last-reg show' + (res.isDup ? ' dup' : '');
    var ev = document.getElementById('lr-event');
    ev.style.background = e.color || '#c8973a'; ev.textContent = e.short + ' · ' + money(e.buyin);
    document.getElementById('lr-name').innerHTML = esc(name) + (country ? ' ' + countryFlag(country) : '') + (res.isDup ? '<span class="lr-badge dup">DUPLICATE</span>' : '') + (res.isReentry && !res.isDup ? '<span class="lr-badge reentry">RE-ENTRY</span>' : '');
    var seat = document.getElementById('lr-seat'); seat.textContent = 'Assigning seat...'; seat.className = 'lr-seat pending';
    document.getElementById('lr-warn').innerHTML = (res.warnings || []).map(function(w) { return '<div class="lr-warn ' + (w.kind === 'late' ? 'late' : 'else') + '">' + esc(w.text) + '</div>'; }).join('');
    setTimeout(function() {
      fetch('/api/state?event=' + encodeURIComponent(e.id) + '&lite=1').then(function(r) { return r.json(); }).then(function(data) {
        if (!data || !data.tournament) { seat.textContent = 'Registered'; seat.className = 'lr-seat'; return; }
        states[e.id] = data;
        var s = findSeat(data, name);
        seat.className = 'lr-seat';
        var waiting = (data.tournament.unseated || []).some(function(u) { return u.name === name; });
        seat.textContent = s ? ('Table ' + s.table + ' Seat ' + s.seat) : (data.tournament.seatingMode === 'manual' ? 'Added to queue (manual mode)' : (waiting ? 'No seat free — awaiting seat' : 'Registered'));
        if (!s && waiting && data.tournament.seatingMode !== 'manual') seat.className = 'lr-seat pending';
        renderLog();
      }).catch(function() { seat.textContent = 'Registered'; seat.className = 'lr-seat'; });
    }, 800);
  }
  function findSeat(data, name) {
    var tm = (data.tournament && data.tournament.tableMap) || [];
    for (var i = 0; i < tm.length; i++) for (var j = 0; j < tm[i].players.length; j++) if (tm[i].players[j].name === name) return { table: tm[i].num, seat: tm[i].players[j].seatNum };
    return null;
  }

  /* ---- stats ---- */
  function renderStats() {
    var acc = acceptingEvents();
    var shown = acc.length ? acc : events;
    var one = document.getElementById('stats-one'), multi = document.getElementById('stats-multi'), rs = document.getElementById('re-strip');
    if (shown.length === 1) {
      var st = states[shown[0].id]; var d = st && st.tournament;
      one.style.display = 'flex'; multi.style.display = 'none';
      if (d) {
        var cumE = (d.players || 0) + (d.inheritedEntries || 0);
        document.getElementById('s-active').textContent = d.active || '-';
        document.getElementById('s-entries').textContent = cumE || '-';
        document.getElementById('s-tables').textContent = d.tables || '-';
        document.getElementById('s-mode').textContent = (d.seatingMode || 'auto').toUpperCase();
        if (d.reentryUntil > 0) {
          rs.style.display = 'flex'; rs.className = 'reentry-strip ' + (d.reentryOpen ? 'open' : 'closed');
          document.getElementById('re-lbl2').textContent = d.reentryOpen ? 'Re-entries OPEN' : 'Re-entries CLOSED';
          document.getElementById('re-desc2').textContent = d.reentryDesc || '';
        } else rs.style.display = 'none';
      }
    } else {
      one.style.display = 'none'; rs.style.display = 'none';
      multi.style.display = shown.length ? 'block' : 'none';
      multi.innerHTML = shown.map(function(e) {
        var st = states[e.id]; var d = st && st.tournament;
        var cumE = d ? (d.players || 0) + (d.inheritedEntries || 0) : '-';
        return '<div class="sm-row" style="border-left:6px solid ' + esc(e.color || '#888') + '"><span class="sm-name">' + esc(e.short) + '</span><span>Active <b>' + (d ? d.active : '-') + '</b></span><span>Entries <b>' + cumE + '</b></span><span>Tables <b>' + (d ? d.tables : '-') + '</b></span><span class="sm-mode">' + esc(d ? (d.seatingMode || 'auto').toUpperCase() : '') + '</span></div>';
      }).join('');
    }
  }

  /* ---- log ---- */
  function logRows() {
    var q = rlFilter.toLowerCase();
    var evs = events;
    if (!q) {
      if (rlTab === 'open') { var a = acceptingEvents(); evs = a.length ? a : events; }
      else if (rlTab !== 'all') evs = events.filter(function(e) { return e.id === rlTab; });
    }
    var rows = [];
    evs.forEach(function(e) {
      var st = states[e.id]; var lg = st && st.tournament && st.tournament.regLog || [];
      lg.forEach(function(r, i) {
        if (q && (r.name || '').toLowerCase().indexOf(q) < 0) return;
        rows.push({ ev: e, pid: r.playerId, ts: r.ts, isDup: r.isDup, num: lg.length - i, name: r.name, country: r.country, isDup: r.isDup, isReentry: !!r.isReentry, late: !!r.late, time: new Date(r.ts || Date.now()), table: r.tableNum, seat: r.seatNum });
      });
    });
    rows.sort(function(a, b) { return b.time - a.time; });
    return { rows: rows, multi: evs.length > 1 };
  }
  function renderTabs() {
    var t = document.getElementById('rl-tabs');
    var tabs = [{ id: 'open', label: 'Open now' }, { id: 'all', label: 'All events' }].concat(events.map(function(e) { return { id: e.id, label: e.short, color: e.color }; }));
    t.innerHTML = tabs.map(function(x) { return '<button class="rl-tab' + (rlTab === x.id ? ' on' : '') + '" data-tab="' + esc(x.id) + '"' + (x.color ? ' style="border-bottom-color:' + esc(x.color) + '"' : '') + '>' + esc(x.label) + '</button>'; }).join('');
    var bs = t.querySelectorAll('.rl-tab');
    for (var i = 0; i < bs.length; i++) bs[i].addEventListener('click', function(ev) { rlTab = ev.currentTarget.getAttribute('data-tab'); renderTabs(); renderLog(); });
  }
  function renderLog() {
    var res = logRows(); var rows = res.rows; var lst = document.getElementById('rl-list');
    document.getElementById('rl-count').textContent = rows.length;
    if (!rows.length) { lst.innerHTML = '<div class="rl-empty">' + (rlFilter ? 'No names match' : 'No registrations yet') + '</div>'; return; }
    var scroll = lst.scrollTop;
    lst.innerHTML = rows.map(function(r) {
      var seatStr = r.table ? 'T' + r.table + ' S' + r.seat : '...';
      var ts = pad2(r.time.getHours()) + ':' + pad2(r.time.getMinutes()) + ':' + pad2(r.time.getSeconds());
      return '<div class="rl-row' + (r.isDup ? ' dup-row' : '') + '">' + (res.multi || rlFilter ? '<span class="rl-tag" style="background:' + esc(r.ev.color || '#888') + '">' + esc(r.ev.short) + '</span>' : '<span class="rl-num">' + r.num + '</span>') +
        '<span class="rl-name">' + esc(r.name) + (r.country ? ' ' + countryFlag(r.country) : '') + (r.isDup ? ' <span class="lr-badge dup">DUP</span>' : '') + (r.isReentry && !r.isDup ? ' <span class="lr-badge reentry">RE-ENTRY</span>' : '') + (r.late ? ' <span class="lr-badge late">LATE</span>' : '') + '</span>' +
        '<span class="rl-seat">' + seatStr + '</span><span class="rl-time">' + ts + '</span>' + (!r.isDup && canUndo(r.ev.id, r.pid, r.ts) ? undoBtn(r.ev.id, r.pid, r.name) : '') + '</div>';
    }).join('');
    lst.scrollTop = scroll;
  }

  /* ---- search box ---- */
  var rlSearch = document.getElementById('rl-search'); var rlClear = document.getElementById('rl-search-clear');
  function setRlFilter(v) { rlFilter = v; rlClear.className = 'rl-search-clear' + (v ? ' show' : ''); renderLog(); }
  function armRlTimer() { clearTimeout(rlSearchTimer); rlSearchTimer = setTimeout(function() { rlSearch.blur(); scanInput.focus(); }, 15000); }
  rlSearch.addEventListener('input', function() { setRlFilter(rlSearch.value.trim()); armRlTimer(); });
  rlSearch.addEventListener('focus', armRlTimer);
  rlSearch.addEventListener('blur', function() { clearTimeout(rlSearchTimer); });
  rlSearch.addEventListener('keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); rlSearch.blur(); scanInput.focus(); } });
  rlClear.addEventListener('click', function() { rlSearch.value = ''; setRlFilter(''); });
  scanInput.addEventListener('keydown', function(e) { if (e.key === 'Enter') { e.preventDefault(); doScan(); } });
  scanInput.addEventListener('input', function() { showSuggest(scanInput.value); });
  scanInput.addEventListener('blur', function() { setTimeout(function() { document.getElementById('suggest-list').className = 'suggest-list'; }, 200); });

  /* ---- polling ---- */
  function getJson(url, ms) {
    var ac = window.AbortController ? new AbortController() : null;
    var tm = setTimeout(function() { if (ac) ac.abort(); }, ms || 4000);
    return fetch(url, { signal: ac ? ac.signal : undefined }).then(function(r) { clearTimeout(tm); if (!r.ok) throw new Error('http ' + r.status); return r.json(); }, function(e) { clearTimeout(tm); throw e; });
  }
  var evSeq = 0, evApplied = 0, stSeq = {}, stApplied = {};   // a response older than one already applied is dropped
  function poll() {
    var mySeq = ++evSeq;
    getJson('/api/events').then(function(d) {
      if (mySeq <= evApplied) return;
      evApplied = mySeq;
      events = d.events || [];
      if (typeof d.serverNow === 'number') serverOffset = d.serverNow - Date.now();
      lastOk = true;
      checkAcceptChange(); renderHeader(); renderPick(); renderTabs();
      var seen = {};
      events.forEach(function(e) {
        seen[e.id] = true;
        var sq = (stSeq[e.id] = (stSeq[e.id] || 0) + 1);
        getJson('/api/state?event=' + encodeURIComponent(e.id) + '&lite=1').then(function(data) { if (data && data.tournament && sq > (stApplied[e.id] || 0)) { stApplied[e.id] = sq; states[e.id] = data; renderStats(); renderLog(); renderLastUndo(); checkUndoResults(); } }).catch(function() {});
      });
      Object.keys(states).forEach(function(id) { if (!seen[id]) delete states[id]; });
      renderStats(); renderLog();
    }).catch(function() { lastOk = false; document.getElementById('dot').className = 'reg-dot'; });
  }
  function loadMembers() {
    getJson('/api/members', 8000).then(function(d) {
      if (d && d.members && d.members.length) { memberList = d.members; document.getElementById('member-count').textContent = 'Members: ' + d.members.length + ' loaded'; }
    }).catch(function() {});
  }
  loadMembers(); setInterval(loadMembers, 30000);
  poll(); setInterval(poll, 2000);
  setInterval(function() { renderHeader(); renderPick(); renderLastUndo(); checkUndoResults(); }, 1000);   // countdowns tick every second
}

function getRegisterHTML() {
  var src = counterClient.toString();
  var body = src.substring(src.indexOf('{') + 1, src.lastIndexOf('}'));
  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no"><meta name="apple-mobile-web-app-title" content="SPC Counter"><link rel="apple-touch-icon" href="/display/spc-logo.png"><title>SPC Registration</title><style>' + COUNTER_CSS + COUNTER_CSS_NEW + '</style></head><body>' + COUNTER_BODY + '<script>' + COUNTER_SUGGEST_JS + body + '</script></body></html>';
}

const DISPLAY_PAGE_CSS = `html,body{cursor:none;margin:0;padding:0;background:#020806;overflow:hidden;font-family:'Rajdhani',sans-serif;color:#e4f0e8}
.fs-late{font-size:1.6vw;color:#c8973a;letter-spacing:.08em;margin-bottom:2vh;min-height:1.8vw;text-align:center}
.dsp{display:flex;width:100vw;height:100vh;background:#020806}
.dsp-half{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;border-left:1px solid #123022;position:relative}
.dsp-half:first-child{border-left:none}
.dsp-band{position:absolute;top:0;left:0;right:0;padding:1.5vh 0;text-align:center;font-size:3.2vw;font-weight:800;letter-spacing:.2em;text-transform:uppercase;color:#04080a}
.dsp-level{font-size:2.6vw;letter-spacing:.25em;text-transform:uppercase;font-weight:700;margin-bottom:.5vh}
.dsp-clock{font-size:15vw;font-weight:700;line-height:1;letter-spacing:-.03em;margin-bottom:2vh}
.dsp-blinds{font-size:2.6vw;color:#b2d4ba;margin-bottom:2vh}
.dsp-blinds b{color:#e4f0e8;font-size:3.4vw}
.dsp-next{font-size:1.7vw;color:#e4f0e8;margin-bottom:2vh;white-space:nowrap}
.dsp-next span{color:rgba(255,255,255,0.4);font-size:1.2vw;letter-spacing:.15em}
.dsp-stats{display:flex;gap:3vw;font-size:2vw;color:#9ab8a2}
.dsp-stats b{color:#e4f0e8}
.dsp-late{font-size:1.6vw;color:#c8973a;margin-top:2vh;min-height:1.8vw;text-align:center}
.dsp-logo{width:100vw;height:100vh;display:flex;align-items:center;justify-content:center;background:radial-gradient(ellipse at center,#09180c 0%,#020806 72%)}
.dsp-logo img{width:28vw;opacity:.9}
.dsp-logo-s{width:20vw;opacity:.8}
.dsp-msg{color:#9ab8a2;padding:6vh 4vw;font-size:2vw}
#conn-dot{position:fixed;right:1.2vw;bottom:1.2vh;width:1.4vw;height:1.4vw;border-radius:50%;background:#e05a5a;display:none;z-index:100}
#recon{position:fixed;left:0;right:0;bottom:2vh;text-align:center;color:#e05a5a;font-size:2.4vw;letter-spacing:.2em;text-transform:uppercase;display:none;z-index:100}
`;

/* The display page's browser code is a real function so Node syntax-checks it; its source is injected into the page. */
function displayClient() {
  /* Runs in the browser (injected as page source). A passive screen: pinned from the URL (?screen=main|side or ?event=<id>[,<id>]),
     it never chooses anything itself. */
  var params = {};
  location.search.replace(/^\?/, '').split('&').forEach(function(p) { var kv = p.split('='); if (kv[0]) params[decodeURIComponent(kv[0])] = decodeURIComponent(kv[1] || ''); });
  var query = params.screen ? 'screen=' + encodeURIComponent(params.screen) : (params.event ? 'event=' + encodeURIComponent(params.event) : '');
  var data = null;          // last /api/display response
  var offset = 0;           // server clock minus this device's clock (midpoint method)
  var lastOk = 0;           // device time of the last good poll
  var sig = '';             // what the DOM was last built from
  var payPage = 0, payTimer = 0;
  var root = document.getElementById('root');
  var dot = document.getElementById('conn-dot'), recon = document.getElementById('recon');

  function esc(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function fmtTime(s) { if (!s && s !== 0) return '--:--'; if (s < 0) s = 0; return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60); }
  function mmss(ms) { var s = Math.max(0, Math.ceil(ms / 1000)); return Math.floor(s / 60) + ':' + pad2(s % 60); }
  function nowSrv() { return Date.now() + offset; }
  function secsOf(ev) {
    var c = ev.clock || {};
    if (ev.display && ev.display.levelKind === 'complete') return 0;
    if (c.status === 'running' && typeof c.levelEndsAt === 'number') return Math.max(0, Math.ceil((c.levelEndsAt - nowSrv()) / 1000));
    return Math.max(0, c.pausedSecs || 0);
  }
  function timerColor(secs) { return secs <= 60 ? '#e05a5a' : secs <= 300 ? '#c8973a' : '#e4f0e8'; }

  /* "Late registration until end of Level 8" -> "ends in 4:59" (inside 15 min) -> "closed". Advisory, as on the counter. */
  function lateLine(ev) {
    var r = ev.reg; if (!r || r.lateRegLevel == null || r.status === 'notOpen') return '';
    var now = nowSrv();
    if (r.state === 'open' || r.state === 'notOpen') {
      if (typeof r.lateRegEndsAt === 'number' && r.lateRegEndsAt > now && r.lateRegEndsAt - now <= 900000) return 'Late registration ends in ' + mmss(r.lateRegEndsAt - now);
      return 'Late registration until end of Level ' + r.lateRegLevel;
    }
    return 'Late registration closed';
  }

  function singleHTML(ev) {
    var m = ev.display, h = '';
    if (m.isMainEvent) h += '<img src="/display/n8-logo.png" alt="Natural8" style="position:absolute;top:2vh;right:2.5vw;height:6vh;object-fit:contain;mix-blend-mode:screen;z-index:10">';
    h += '<div class="fs-name" style="color:' + esc(m.color) + '">' + esc(m.group) + '</div>';
    if (m.subtitle) h += '<div style="font-size:1.2vw;color:rgba(255,255,255,0.3);letter-spacing:0.3em;text-transform:uppercase;margin-bottom:0.3vh">' + esc(m.subtitle) + '</div>';
    h += '<div class="fs-level" style="color:' + (m.levelKind === 'break' ? '#c8973a' : esc(m.color)) + '">' + esc(m.levelText) + '</div>';
    if (m.note) h += '<div class="fs-note">' + esc(m.note) + '</div>';
    h += '<div class="fs-clock" id="clk">--:--</div>';
    if (m.blinds.length) h += '<div class="fs-blinds">' + m.blinds.map(function(b) { return '<div class="fs-blind"><div class="fs-blind-lbl">' + esc(b[0]) + '</div><div class="fs-blind-val">' + esc(b[1]) + '</div></div>'; }).join('') + '</div>';
    if (m.nextText) h += '<div class="fs-next"><span style="color:rgba(255,255,255,0.4);font-size:1.2vw;letter-spacing:.15em">NEXT &nbsp;</span><span>' + esc(m.nextText) + '</span></div>';
    h += '<div class="fs-late" id="late"></div>';
    h += '<div class="fs-stats"><img src="/display/spc-logo.png" alt="SPC" style="height:10vh;object-fit:contain"><div style="display:flex;flex-direction:column;justify-content:center;gap:2.5vh;background:rgba(0,0,0,0.35);border:1px solid rgba(255,255,255,0.07);border-radius:10px;padding:2vh 1.8vw">' +
      m.stats.map(function(st) {
        var style = st.color ? ' style="color:' + esc(st.color) + (st.fontSize ? ';font-size:' + esc(st.fontSize) : '') + '"' : '';
        return '<div class="fs-stat"><div class="fs-stat-lbl">' + esc(st.lbl) + '</div><div class="fs-stat-val"' + style + (st.id === 'nextBreak' ? ' id="nb"' : '') + '>' + esc(st.id === 'nextBreak' ? '' : st.val) + '</div>' + (st.sub ? '<div style="font-size:0.9vw;color:rgba(255,255,255,0.4);margin-top:0.3vh">' + esc(st.sub) + '</div>' : '') + '</div>';
      }).join('') + '</div></div>';
    h += '<div id="pay"></div>';
    return h;
  }
  function payHTML(m) {
    var rows = m.payouts.rows; if (!m.payouts.published || !rows.length) return '';
    var pages = Math.max(1, Math.ceil(rows.length / 10)); var page = payPage % pages;
    var pos = ['#f0c040', '#c8d0d8', '#c87a3a'];
    return '<div style="position:absolute;right:2.5vw;top:50%;transform:translateY(-50%);display:flex;flex-direction:column;gap:1.4vh;align-items:flex-end;z-index:5"><div style="font-size:1vw;color:rgba(255,255,255,0.4);letter-spacing:0.25em;text-transform:uppercase;margin-bottom:0.4vh;text-align:right">Payouts' + (pages > 1 ? ' · ' + (page + 1) + '/' + pages : '') + '</div>' +
      rows.slice(page * 10, (page + 1) * 10).map(function(p) {
        var fs = p.top === 0 ? '3vw' : p.top === 1 ? '2.5vw' : p.top === 2 ? '2.2vw' : '1.9vw';
        return '<div style="text-align:right;display:flex;align-items:baseline;justify-content:flex-end;gap:0.6vw">' + (p.names ? '<span style="font-size:1vw;color:rgba(255,255,255,0.45)">' + esc(p.names) + '</span>' : '') + '<span style="font-size:1.2vw;color:rgba(255,255,255,0.5);letter-spacing:0.1em;text-transform:uppercase">' + esc(p.label) + '</span><span style="font-family:Rajdhani,sans-serif;font-size:' + fs + ';font-weight:700;color:' + (p.top >= 0 ? pos[p.top] : '#b2d4ba') + '">' + esc(p.text) + '</span></div>';
      }).join('') + '</div>';
  }
  function halfHTML(ev, i) {
    if (!ev || !ev.live) return '<div class="dsp-half"><img class="dsp-logo-s" src="/display/spc-logo.png" alt="SPC"></div>';
    var m = ev.display;
    var blinds = m.levelKind === 'break' ? esc(m.note || 'Break') : m.blinds.map(function(b) { return esc(b[0]) + ' <b>' + esc(b[1]) + '</b>'; }).join('  ');
    var keep = { players: 1, avg: 1 };
    var stats = m.stats.filter(function(s) { return keep[s.id]; }).map(function(s) { return '<span>' + esc(s.lbl) + ' <b>' + esc(s.val) + '</b></span>'; }).join('');
    return '<div class="dsp-half"><div class="dsp-band" style="background:' + esc(m.color) + '">' + esc(m.short) + '</div><div class="dsp-level" style="color:' + (m.levelKind === 'break' ? '#c8973a' : esc(m.color)) + '">' + esc(m.levelText) + '</div><div class="dsp-clock" id="clk' + i + '">--:--</div><div class="dsp-blinds">' + blinds + '</div>' + (m.nextText ? '<div class="dsp-next"><span>NEXT</span> ' + esc(m.nextText) + '</div>' : '') + '<div class="dsp-stats">' + stats + '</div><div class="dsp-late" id="late' + i + '"></div></div>';
  }

  function build() {
    var d = data; if (!d) { root.innerHTML = ''; return; }
    var key = d.layout + '|' + JSON.stringify(d.events.map(function(e) { return e.live ? e.display : null; }));
    if (key === sig) return;
    sig = key; payPage = 0;
    if (d.layout === 'single' && d.events[0] && d.events[0].live) {
      var ev = d.events[0];
      root.innerHTML = '<div class="clock-fs" style="background:radial-gradient(ellipse at center, ' + esc(ev.display.bgDeep) + ' 0%, #020806 72%)">' + singleHTML(ev) + '</div>';
    } else if (d.layout === 'split') {
      root.innerHTML = '<div class="dsp">' + halfHTML(d.events[0], 0) + halfHTML(d.events[1], 1) + '</div>';
    } else {
      root.innerHTML = '<div class="dsp-logo"><img src="/display/spc-logo.png" alt="SPC"></div>';
    }
  }
  function tick() {
    var d = data;
    if (d) {
      var dim = lastOk && Date.now() - lastOk > 60000;
      if (d.layout === 'single' && d.events[0] && d.events[0].live) {
        var ev = d.events[0], secs = secsOf(ev), c = document.getElementById('clk');
        if (c) { c.textContent = fmtTime(secs); c.style.color = timerColor(secs); c.style.opacity = dim ? '0.35' : '1'; }
        var nbEl = document.getElementById('nb');
        if (nbEl) { var st = null; ev.display.stats.forEach(function(s) { if (s.id === 'nextBreak') st = s; }); if (st) { var nb = Math.round(secs / 60 + st.after); nbEl.textContent = nb >= 60 ? Math.floor(nb / 60) + 'h ' + (nb % 60) + 'm' : nb + 'm'; } }
        var late = document.getElementById('late'); if (late) late.textContent = lateLine(ev);
        var pay = document.getElementById('pay'); if (pay) { var ph = payHTML(ev.display); if (pay.getAttribute('data-h') !== ph) { pay.setAttribute('data-h', ph); pay.innerHTML = ph; } }
      } else if (d.layout === 'split') {
        for (var i = 0; i < 2; i++) {
          var e2 = d.events[i]; if (!e2 || !e2.live) continue;
          var s2 = secsOf(e2), c2 = document.getElementById('clk' + i);
          if (c2) { c2.textContent = fmtTime(s2); c2.style.color = timerColor(s2); c2.style.opacity = dim ? '0.35' : '1'; }
          var l2 = document.getElementById('late' + i); if (l2) l2.textContent = lateLine(e2);
        }
      }
    }
    var gap = lastOk ? Date.now() - lastOk : 0;
    dot.style.display = (gap > 10000 || !lastOk) ? 'block' : 'none';
    recon.style.display = gap > 60000 ? 'block' : 'none';
  }

  var pollSeq = 0, appliedSeq = 0, samples = [];   // samples: last 10 clock-offset readings with their round-trip time
  function poll() {
    if (!query) { root.innerHTML = '<div class="dsp-msg">Open this page as /display?screen=main, /display?screen=side or /display?event=ID</div>'; return; }
    var t0 = Date.now();
    var my = ++pollSeq;
    var ac = window.AbortController ? new AbortController() : null;
    var tm = setTimeout(function() { if (ac) ac.abort(); }, 4000);
    fetch('/api/display?' + query, { signal: ac ? ac.signal : undefined }).then(function(r) { clearTimeout(tm); if (!r.ok) throw new Error('http ' + r.status); return r.json(); }, function(e) { clearTimeout(tm); throw e; }).then(function(d) {
      if (my <= appliedSeq) return;
      appliedSeq = my;
      var t1 = Date.now();
      // Trust the reading with the shortest round trip (least network jitter in it), not simply the latest one.
      samples.push({ o: d.serverNow - (t0 + t1) / 2, r: t1 - t0 });
      if (samples.length > 10) samples.shift();
      var best = samples[0]; samples.forEach(function(x) { if (x.r < best.r) best = x; });
      offset = best.o;
      data = d; lastOk = t1; build(); tick();
    }).catch(function() { /* keep the last picture and keep counting */ });
  }
  /* payout paging every 10s */
  setInterval(function() { payPage++; var d = data; if (d && d.layout === 'single' && d.events[0] && d.events[0].live) { var pay = document.getElementById('pay'); if (pay) { var ph = payHTML(d.events[0].display); pay.setAttribute('data-h', ph); pay.innerHTML = ph; } } }, 10000);
  /* keep awake where the browser allows it (secure contexts only; a LAN http page relies on caffeinate instead) */
  var wl = null;
  function reqWake() { if (navigator.wakeLock && !wl) { navigator.wakeLock.request('screen').then(function(l) { wl = l; l.addEventListener('release', function() { wl = null; }); }).catch(function() {}); } }
  document.addEventListener('click', reqWake);
  document.addEventListener('visibilitychange', function() { if (!document.hidden) reqWake(); });
  reqWake();
  poll(); setInterval(poll, 1000);
  setInterval(tick, 250);
}

function getDisplayHTML() {
  var src = displayClient.toString();
  var body = src.substring(src.indexOf('{') + 1, src.lastIndexOf('}'));
  return '<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-status-bar-style" content="black"><meta name="apple-mobile-web-app-title" content="SPC Display"><link rel="apple-touch-icon" href="/display/spc-logo.png"><title>SPC Display</title><link rel="stylesheet" href="/fonts/fonts.css"><style>' + DISPLAY_ASSETS.css + DISPLAY_PAGE_CSS + '</style></head><body><div id="root"></div><div id="conn-dot"></div><div id="recon">Reconnecting</div><script>' + body + '</script></body></html>';
}

module.exports = {
  start: function(port, callback) {
    httpServer = http.createServer(function(req, res) {
      var path = url.parse(req.url).pathname;
      // Cross-origin access is allowed ONLY for the two read-only endpoints the desk window itself needs (/api/net, /health).
      // Everything else is same-origin only: no CORS headers, and no preflight answer, so a web page on another origin cannot POST.
      var corsOpen = (path === '/api/net' || path === '/health');
      if (corsOpen) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Cache-Control,Pragma');
      }
      if (req.method === 'OPTIONS') { res.writeHead(corsOpen ? 204 : 404); res.end(); return; }
      // A simple cross-origin POST (text/plain, no-cors) skips preflight and would still run, so refuse any POST whose Origin is not this server.
      if (req.method === 'POST') {
        var orig = req.headers.origin;
        if (orig && orig !== 'http://' + req.headers.host && orig !== 'https://' + req.headers.host) { res.writeHead(403, {'Content-Type': 'application/json'}); res.end('{"ok":false,"error":"cross_origin","message":"Cross-origin requests are not allowed."}'); return; }
      }
      if (path === '/') { res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}); res.end(getFloorHTML()); }
      else if (path === '/register') { res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}); res.end(getRegisterHTML()); }
      else if (path === '/api/net') { res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'}); res.end(JSON.stringify({ addrs: lanAddrs(), serverNow: Date.now() })); }
      else if (path === '/health') { res.writeHead(200, {'Content-Type': 'application/json'}); res.end(JSON.stringify({ ok: true, v: 12, regGuard: !!REG, shared: !!SHARED_JS })); }
      else if (path === '/display') { res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}); res.end(getDisplayHTML()); }
      else if (path === '/display/spc-logo.png' || path === '/display/n8-logo.png' || path === '/apple-touch-icon.png' || path === '/apple-touch-icon-precomposed.png') {
        var logo = path === '/display/n8-logo.png' ? DISPLAY_ASSETS.n8 : DISPLAY_ASSETS.spc;
        if (!logo) { res.writeHead(404); res.end(''); } else { res.writeHead(200, {'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400'}); res.end(logo); }
      }
      else if (path.indexOf('/fonts/') === 0) {
        var fname = path.slice(7);
        if (!/^[A-Za-z0-9._-]+$/.test(fname) || fname.indexOf('..') >= 0) { res.writeHead(404); res.end(''); }
        else {
          var fp = FONT_DIR + '/' + fname;
          fs.readFile(fp, function(err, buf) {
            if (err) { res.writeHead(404); res.end(''); return; }
            res.writeHead(200, {'Content-Type': /\.woff2$/.test(fname) ? 'font/woff2' : (/\.css$/.test(fname) ? 'text/css' : 'application/octet-stream'), 'Cache-Control': 'public, max-age=3600'}); res.end(buf);
          });
        }
      }
      else if (path === '/api/display') {
        var qd = url.parse(req.url, true).query; var dnow = Date.now(); var dlayout, dids;
        if (qd.screen) {
          var sc = screens[qd.screen];
          if (!sc) { sendJson(res, 400, { ok: false, error: 'unknown_screen', message: 'screen must be main or side' }); return; }
          dlayout = sc.layout; dids = sc.events.slice();
        } else if (qd.event) {
          dids = String(qd.event).split(',').slice(0, 2); dlayout = dids.length > 1 ? 'split' : 'single';
        } else { sendJson(res, 400, { ok: false, error: 'missing_screen', message: 'Name a screen (?screen=main|side) or an event (?event=ID)' }); return; }
        var dents = dids.map(function(id) {
          var slot = hasEvent(id) ? liveEvents[id] : null;
          if (!slot || !slot.tournament || !slot.tournament.display || !slot.clock) return { eventId: id, live: false };
          var c = slot.clock;
          return { eventId: id, live: true, display: slot.tournament.display, reg: regSummary(slot.tournament, dnow),
            clock: { status: c.status || (c.running ? 'running' : 'paused'), levelEndsAt: c.levelEndsAt == null ? null : c.levelEndsAt, pausedSecs: c.pausedSecs == null ? null : c.pausedSecs } };
        });
        if (dlayout === 'single' && !(dents[0] && dents[0].live)) dlayout = 'logo';
        if (dlayout === 'split' && !dents.some(function(e) { return e.live; })) dlayout = 'logo';
        if (dlayout === 'logo') dents = [];
        sendJson(res, 200, { serverNow: dnow, layout: dlayout, events: dents });
      }
      else if (path === '/api/members') { sendJson(res, 200, { members: membersList || [] }); }
      else if (path === '/api/events') {
        var evs = Object.keys(liveEvents).map(function(id) {
          var e = liveEvents[id]; var t = e.tournament || {}; var c = e.clock || {};
          var st = c.status || (c.running ? 'running' : 'paused');
          return { id: id, name: t.eventName || '', short: t.eventShort || t.eventName || '', color: t.eventColor || '', eventType: t.eventType || '', buyin: t.buyin || 0, running: !!c.running, status: st, reg: regSummary(e.tournament, Date.now()) };
        });
        sendJson(res, 200, { events: evs, serverNow: Date.now() });
      }
      else if (path === '/api/state') {
        var evId = url.parse(req.url, true).query.event;
        if (!evId) sendJson(res, 400, { ok: false, error: 'missing_event', message: 'No event given. Reload this page.' });
        else if (!hasEvent(evId)) sendJson(res, 404, { ok: false, error: 'unknown_event', message: 'That event is no longer live on the desk.' });
        else {
          var slot = liveEvents[evId];
          // The member list is never part of this response (it is large and polled every 1-2 s): it has its own route, /api/members.
          // ?lite=1 is still accepted and now means the same thing as no parameter.
          sendJson(res, 200, { eventId: evId, clock: slot.clock, tournament: slot.tournament, tablesElsewhere: tablesElsewhere(evId), serverNow: Date.now() });
        }
      }
      else if (path === '/api/action' && req.method === 'POST') {
        var body = '';
        req.on('data', function(c) { body += c; });
        req.on('end', function() {
          var a;
          try { a = JSON.parse(body); } catch(e) { sendJson(res, 400, { ok: false, error: 'bad_json', message: 'Bad request. Reload this page.' }); return; }
          if (!a || typeof a !== 'object' || !a.event) { sendJson(res, 400, { ok: false, error: 'missing_event', message: 'This action has no event. Reload this page.' }); return; }
          if (!hasEvent(a.event)) { sendJson(res, 409, { ok: false, error: 'unknown_event', message: 'That event is no longer live on the desk. Action not applied.' }); return; }
          var result = { ok: true };
          if (a.type === 'open-table') {
            var te = tablesElsewhere(a.event); var tn = Number(a.tableNum);
            if (te[tn] != null) { sendJson(res, 409, { ok: false, error: 'table_in_use', message: 'Table ' + tn + ' is in use by ' + te[tn] + '. Pick another table.' }); return; }
          }
          if (REG && (a.type === 'register' || a.type === 'register-next')) {
            var now = Date.now();
            var ev = liveEvents[a.event].tournament;
            if (ev && ev.reg) {
              var nm = ev.eventShort || ev.eventName || 'This event';
              var name = (typeof a.name === 'string') ? a.name.trim() : '';
              var pend = pendingFor(a.event, now);
              var chk = name ? REG.checkRegistration(ev, name, pend) : { isDup: false, isReentry: false, blocked: null };
              // Day 2 style events: no new entries, no re-entries, ever (an already-seated name just reports as a duplicate)
              if (chk.blocked && chk.blocked.code === 'no_entries') { sendJson(res, 409, { ok: false, error: 'no_entries', message: chk.blocked.message }); return; }
              var w = REG.regWindow(ev.reg, ev.lateRegEndsAt, now);
              if (!w.accepting && !(chk.isDup && ev.noEntries)) {
                var msg = (ev.reg.status === 'closed' && w.closedAt != null) ? (nm + ' registration closed at ' + hm(w.closedAt) + '.') : (nm + ' registration is not open.');
                sendJson(res, 409, { ok: false, error: 'registration_closed', message: msg, event: nm, closedAt: w.closedAt }); return;
              }
              if (chk.blocked) { sendJson(res, 409, { ok: false, error: chk.blocked.code, message: chk.blocked.message }); return; }
              var warnings = [];
              if (w.state === 'lateOver') warnings.push({ kind: 'late', text: 'Late reg for ' + nm + ' ended ' + hm(w.lateRegEndedAt) + ' (grace ended ' + hm(w.adviceEndsAt) + ')' });
              if (name) {
                Object.keys(liveEvents).forEach(function(oid) {
                  if (oid === a.event) return;
                  var ot = liveEvents[oid].tournament; if (!ot) return;
                  var onm = ot.eventShort || ot.eventName || 'another event';
                  (ot.tableMap || []).forEach(function(tb) { (tb.players || []).forEach(function(p) { if (p.name === name) warnings.push({ kind: 'elsewhere', text: 'Still seated in ' + onm + ', Table ' + tb.num }); }); });
                  (ot.unseated || []).forEach(function(p) { if (p.name === name) warnings.push({ kind: 'elsewhere', text: 'Still in ' + onm + ' (not seated yet)' }); });
                });
              }
              if (w.state === 'lateOver') a.late = true;
              result = { ok: true, isDup: chk.isDup, isReentry: chk.isReentry, warnings: warnings, event: nm, state: w.state };
              if (name && !chk.isDup) { (pendingRegs[a.event] = pendingRegs[a.event] || []).push({ name: name, isReentry: chk.isReentry, ts: now }); }
            }
          }
          // A registration's player id is chosen here so the counter can undo exactly that entry.
          if (a.type === 'register') { delete a.playerId; if (a.name) { a.playerId = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8); if (!result.isDup) result.playerId = a.playerId; } }
          // Every action gets an id; the desk answers the ones it reports on in the event state (floorResults).
          a.actionId = 'a' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
          result.actionId = a.actionId;
          try { if (floorActionCallback) floorActionCallback(a); sendJson(res, 200, result); }
          catch(e) { console.error('floor action failed:', e && e.message); sendJson(res, 500, { ok: false, error: 'server_error', message: 'Server error. Action may not have been applied.' }); }
        });
      } else { res.writeHead(404); res.end(''); }
    });
    httpServer.listen(port, '0.0.0.0', function() { callback(httpServer.address().port); });
    httpServer.on('error', function(err) { if (err.code === 'EADDRINUSE') { httpServer.listen(0, '0.0.0.0', function() { callback(httpServer.address().port); }); } });
  },
  broadcastClockState: function(s) { if (!s || !s.eventId) { console.warn('broadcastClockState: payload has no eventId, ignored'); return; } eventSlot(s.eventId).clock = s; },
  broadcastTournamentState: function(s) {
    if (s && s._membersOnly) { membersList = s.members; return; }
    if (s && s._screens) { screens = cleanScreens(s._screens); return; }
    if (s && Array.isArray(s._liveList)) {
      // The desk says which events are live: drop every other event.
      var keep = {};
      s._liveList.forEach(function(i) { keep[i] = true; });
      Object.keys(liveEvents).forEach(function(id) { if (!keep[id]) { delete liveEvents[id]; delete pendingRegs[id]; } });
      return;
    }
    if (!s || !s.eventId) { console.warn('broadcastTournamentState: payload has no eventId, ignored'); return; }
    // An older desk build may still send members inside the event payload: keep the list, never store it with the event.
    if (s.members) { membersList = s.members; s = Object.assign({}, s); delete s.members; }
    eventSlot(s.eventId).tournament = s;
  },
  broadcastMembers: function(m) { membersList = m; },
  onFloorAction: function(cb) { floorActionCallback = cb; },
  onClockRequest: function(cb) {},
  stop: function() { if (httpServer) httpServer.close(); }
};
