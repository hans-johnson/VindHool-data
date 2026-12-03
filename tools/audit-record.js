/**
 * 只读审计：用缓存原始结果页重放一遍选取逻辑，和现有 zone01-fleet.json 对比。
 * 不写任何数据文件，只打印差异并落一份 _recheck 报告，用于改动解析规则后评估影响面。
 * 用法：node tools/audit-record.js
 */
const fs=require('fs'),path=require('path');
const ROOT='C:/Users/PHANT/Documents/Trae-CN/delijn-realtime';
const {parseResults,pickHit,toRecord}=require(ROOT+'/tools/zone01-fleet.js');
const CD=ROOT+'/data/cache/zone01', RAW=CD+'/raw';
const fleet=JSON.parse(fs.readFileSync(ROOT+'/data/fleet.json','utf8')).vehicles;
const cur=JSON.parse(fs.readFileSync(ROOT+'/data/zone01-fleet.json','utf8'));
const OTHER=/^(stib|mivb|tec|otw|nmvb|sncv|sncb)\b/i;
const wl=['De Lijn'];
for(const v of Object.values(cur)){ if(!v||!v.operator)continue; if(OTHER.test(v.operator))continue; if(!wl.includes(v.operator))wl.push(v.operator); }
const rawName=q=>q.replace(/[^a-z0-9]+/gi,'_').slice(0,60)+'.html';
const hasRaw=q=>fs.existsSync(path.join(RAW,rawName(q)));
const pageCache=new Map();
const loadPage=q=>{ if(pageCache.has(q))return pageCache.get(q); let r=null; try{r=parseResults(fs.readFileSync(path.join(RAW,rawName(q)),'utf8'));}catch(e){} pageCache.set(q,r); return r; };
let full=0, partial=0, changed=[], nowHit=[], nowMiss=[], same=0;
for(const f of fs.readdirSync(CD)){
  if(!f.endsWith('.json')||f.startsWith('_'))continue;
  const c=JSON.parse(fs.readFileSync(path.join(CD,f),'utf8'));
  const no=String(c.no||f.replace('.json',''));
  const loc=fleet[no]||[]; if(!loc.length) continue;
  const qs=(c.attempts||[]).map(a=>a.q); if(!qs.length) continue;
  const missing=qs.filter(q=>!hasRaw(q));
  if(missing.length){ partial++; continue; }
  full++;
  const plates=[...new Set(loc.map(x=>x.plate).filter(Boolean))];
  const model=(loc[0]||{}).model||'';
  const localIsTram=loc.some(x=>/tram/i.test(String(x.depot||''))||/(urbos|hermelijn|albatros|pcc|cgta|flexity|t2000|bombardier|siemens|tram)/i.test(String(x.model||'')));
  const ctx={ownerWhitelist:wl,localIsTram,localPlates:plates};
  let best=null,rej='';
  for(const q of qs){ const p=loadPage(q); if(!p)continue; const r=pickHit(p,no,plates[0],model,ctx); if(r.pick){best=toRecord(r.pick);break;} if(r.reject)rej=r.reject; }
  const old=cur[no];
  const d=o=>o?`${o.body}|${o.plate}|${o.from}|${o.to||''}`:'';
  if(best&&!old) nowHit.push({no,rej,now:d(best)});
  else if(!best&&old) nowMiss.push({no,was:d(old),rej});
  else if(best&&old){
    const chgPlate=best.plate!==old.plate, chgFrom=best.from!==old.from, chgTo=(best.to||'')!==(old.to||'');
    if(chgPlate||chgFrom||chgTo) changed.push({no,old:d(old),now:d(best),chgPlate,chgFrom,chgTo});
    else same++;
  } else same++;
}
console.log('raw 完整可重放',full,'  raw 不全(跳过)',partial);
console.log('一致',same,'| 新命中',nowHit.length,'| 失效',nowMiss.length,'| 车牌/日期变化',changed.length);
console.log('\n=== 新命中 '+nowHit.length+' ==='); for(const x of nowHit) console.log(' '+x.no+'  '+x.now+'   ['+(x.rej||'-')+']');
console.log('\n=== 车牌变化 '+changed.filter(x=>x.chgPlate).length+' ===');
for(const x of changed.filter(x=>x.chgPlate)) console.log(' '+x.no+'\n    旧 '+x.old+'\n    新 '+x.now);
console.log('\n=== 仅日期变化 前20（共'+changed.filter(x=>!x.chgPlate).length+'）===');
for(const x of changed.filter(x=>!x.chgPlate).slice(0,20)) console.log(' '+x.no+'  旧 '+x.old+'  →  新 '+x.now);
console.log('\n=== 失效 前10（共'+nowMiss.length+'）===');
for(const x of nowMiss.slice(0,10)) console.log(' '+x.no+'  旧 '+x.was+'   ['+(x.rej||'-')+']');
fs.writeFileSync(ROOT+'/data/_recheck2-2026-11-11.json',JSON.stringify({full,partial,same,nowHit,nowMiss,changed},null,1));
