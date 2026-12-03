/**
 * 缺口扫描（只读）
 *
 * 找出「zone01 有档案、2025 年以后投入、当前仍在役，但本地车队库还没收录」的车号。
 * 数据来源是已抓取的缓存页，不发请求。输出 data/_gap-new.json 供 tools/fetch-add.js 使用。
 *
 * 用法：node tools/gap-scan.js
 */
const fs=require('fs'),path=require('path');
const ROOT='C:/Users/PHANT/Documents/Trae-CN/delijn-realtime';
const {parseResults}=require(ROOT+'/tools/zone01-fleet.js');
const fc=JSON.parse(fs.readFileSync(ROOT+'/data/_fleet-compact.json','utf8'));
const z=JSON.parse(fs.readFileSync(ROOT+'/data/zone01-fleet.json','utf8'));
const RAW=path.join(ROOT,'data','cache','zone01','raw');
const files=fs.readdirSync(RAW).filter(x=>x.endsWith('.html')&&!x.startsWith('_detail'));
// 收集所有 2025 年后投入的车辆号
const byNo=new Map();
for(const f of files){
  let p; try{p=parseResults(fs.readFileSync(path.join(RAW,f),'utf8'));}catch(e){continue;}
  for(const row of p.rows){
    for(const h of row.hist){
      const no=String(h.busnr||'').trim(); if(!no) continue;
      if(!h.from || h.from<'2025-01-01') continue;
      if(h.to) continue;                       // 只在役
      const owner=String(h.owner||'');
      if(!/^de\s*lijn|hengst|polder|staca|bronckaers|mullem|geenens|heyerick|rebex|lenoir|deba/i.test(owner)) continue;
      byNo.set(no,{no,body:row.body,chassis:row.chassis,owner,plate:h.plate||'',from:h.from,src:f});
    }
  }
}
const all=[...byNo.values()].sort((a,b)=>a.no.localeCompare(b.no,undefined,{numeric:true}));
const miss=all.filter(x=>!fc[x.no]);
console.log('2025+ 在役候选 '+all.length+' 台，其中未收录 '+miss.length+' 台\n');
const c={};
for(const x of miss){ const b=String(x.body).replace(/\s+\S*$/,''); c[x.body]=(c[x.body]||0)+1; }
console.log('未收录车型分布：');
for(const [k,v] of Object.entries(c).sort((a,b)=>b[1]-a[1])) console.log('  '+String(v).padStart(3)+'  '+k);
console.log('\n清单：');
for(const x of miss) console.log('  '+x.no.padEnd(8)+String(x.body).padEnd(26)+String(x.plate||'-').padEnd(11)+x.owner.padEnd(12)+x.from);
fs.writeFileSync(path.join(ROOT,'data','_gap-new.json'),JSON.stringify(miss,null,1));
