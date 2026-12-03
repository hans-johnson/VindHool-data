#!/usr/bin/env node
/**
 * backfill-stops.mjs — 用官方站点数据补全 data/index.json 的 stops（坐标 + 站名 + 城市）
 *
 * 数据源（都为 De Lijn / Digitaal Vlaanderen 官方发布）：
 *   1) GTFS stops.txt  —— 坐标、站名（stop_code 即 index.json 的站点 id）
 *   2) OGC API Features Haltes（De Lijn 官方 halte 资源）—— 城市字段 NAAMGEM
 *      https://geo.api.vlaanderen.be/Haltes/ogc/features/v1/collections/Halte/items
 *
 * 用法（在 delijn-realtime/data 下）：
 *   node backfill-stops.mjs            # 写回 index.json（先备份）
 *   node backfill-stops.mjs --dry      # 只统计，不写
 *
 * 行为：只补“缺失或没有坐标”的站点，已有坐标的条目原样保留；不删除任何现有条目。
 * 备份：index.backup-<YYYY-MM-DD>.json
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const DATA = path.dirname(fileURLToPath(import.meta.url));
const HALTES_URL = 'https://geo.api.vlaanderen.be/Haltes/ogc/features/v1/collections/Halte/items';
const GTFS_URL = 'https://data.gtfs.be/delijn/gtfs/be-delijn-gtfs.zip';
const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = a.match(/^--(\w+)(?:=(.*))?$/);
  return m ? [m[1], m[2] ?? true] : [a, true];
}));
const DRY = !!args.dry;

const idxPath = path.join(DATA, 'index.json');
const idx = JSON.parse(fs.readFileSync(idxPath, 'utf8'));

// ---- 1) GTFS stops（优先坐标/站名，与线路几何来源一致）
const gtfsCache = args.gtfsCache || path.join(DATA, '.gtfs-cache', 'gtfs-stops.txt');
const gtfs = new Map();
if (fs.existsSync(gtfsCache)) {
  const rl = readline.createInterface({ input: fs.createReadStream(gtfsCache), crlfDelay: Infinity });
  let h = null, iC, iN, iLa, iLo;
  for await (const line of rl) {
    const c = line.replace('\r', '').split(',');
    if (!h) {
      h = c;
      iC = h.indexOf('stop_code'); iN = h.indexOf('stop_name');
      iLa = h.indexOf('stop_lat'); iLo = h.indexOf('stop_lon');
      continue;
    }
    if (!c[iC]) continue;
    if (!gtfs.has(c[iC])) gtfs.set(c[iC], { n: c[iN], lat: +c[iLa], lon: +c[iLo] });
  }
  console.log('GTFS stops cached', gtfs.size);
} else {
  console.log('GTFS stops.txt 不在地 .gtfs-cache，坐标回退到 Haltes');
}

// ---- 2) Haltes（城市字段）；分页拉全量
async function fetchHaltes() {
  const out = new Map();
  for (let start = 0; ; start += 10000) {
    const r = await fetch(`${HALTES_URL}?f=text/csv&limit=10000&startIndex=${start}`);
    if (!r.ok) throw new Error('Haltes HTTP ' + r.status);
    const text = await r.text();
    const lines = text.split('\n').map(l => l.replace(/\r$/, '')).filter(Boolean);
    if (lines.length <= 1) break;
    let added = 0;
    for (const l of lines.slice(1)) {
      const c = l.split(',');
      const id = c[3], name = c[4], gem = c[8], pt = c[9] || '';
      if (!id) continue;
      const m = pt.match(/POINT \(([-\d.]+) ([-\d.]+)\)/);
      if (out.has(id)) continue;
      out.set(id, { n: name, p: gem, lon: m ? +m[1] : NaN, lat: m ? +m[2] : NaN });
      added++;
    }
    console.log(`haltes page ${start}: +${added}`);
    if (lines.length - 1 < 10000) break;
  }
  return out;
}
const haltes = await fetchHaltes();
console.log('haltes total', haltes.size);

// ---- 3) 统计现状
const refIds = new Set();
for (const line of Object.values(idx.lines)) for (const d of line.dirs) for (const s of d.stops) refIds.add(s);
const hasCoord = id => {
  const e = idx.stops[id];
  return e && Number.isFinite(e.lat) && Number.isFinite(e.lon);
};
const before = { entries: Object.keys(idx.stops).length, refs: refIds.size, withCoord: [...refIds].filter(hasCoord).length };
const preCoord = new Set([...refIds].filter(hasCoord));
const round = v => Math.round(v * 1e5) / 1e5;

// ---- 4) 补全
let filled = 0, updatedExisting = 0, filledFromHalteOnly = 0;
const stillMissing = [];
for (const id of refIds) {
  if (hasCoord(id)) continue;
  const g = gtfs.get(id);
  const h = haltes.get(id);
  const src = g ? { lat: g.lat, lon: g.lon, n: g.n, p: h?.p || idx.stops[id]?.p || '' }
    : h && Number.isFinite(h.lat) ? { lat: h.lat, lon: h.lon, n: h.n, p: h.p || '' } : null;
  if (!src || !Number.isFinite(src.lat) || !Number.isFinite(src.lon)) { stillMissing.push(id); continue; }
  if (!g) filledFromHalteOnly++;
  const old = idx.stops[id];
  if (old) updatedExisting++;
  idx.stops[id] = {
    n: old?.n || src.n || '',
    p: old?.p || src.p || '',
    lat: round(src.lat),
    lon: round(src.lon),
  };
  if (!old) filled++;
}
const afterWithCoord = [...refIds].filter(hasCoord).length;
const afterEntries = Object.keys(idx.stops).length;
const missingIds = [...refIds].filter(id => !hasCoord(id));
const noCity = [...refIds].filter(id => idx.stops[id] && !idx.stops[id].p).length;

// ---- 5) 报告
const ktLines = Object.entries(idx.lines).filter(([, l]) => l.nr === 'KT');
console.log('\n== 补全结果 ==');
console.log(`index.json stops 条目 ${before.entries} -> ${afterEntries}（新增 ${afterEntries - before.entries}）`);
console.log(`被引用站点 ${before.refs}：有坐标 ${before.withCoord} (${(100 * before.withCoord / before.refs).toFixed(1)}%) -> ${afterWithCoord} (${(100 * afterWithCoord / before.refs).toFixed(2)}%)`);
console.log(`本次新补 ${filled} 个站点（另有 ${updatedExisting} 个原有条目补齐坐标；其中 GTFS 无、仅 Haltes 提供 ${filledFromHalteOnly} 个），仍无坐标 ${missingIds.length}`);
if (missingIds.length) console.log('  仍缺：', missingIds.slice(0, 20).join(', '));
console.log(`城市字段缺失 ${noCity} 个站点（p 为空）`);
for (const [k, l] of ktLines) {
  for (const d of l.dirs) {
    const n = d.stops.length, ok = d.stops.filter(hasCoord).length;
    console.log(`KT ${k} dir${d.code} ${d.dest}: ${ok}/${n} 有坐标`);
  }
}
// 其余线路缺坐标比例
const others = Object.entries(idx.lines).filter(([, l]) => l.nr !== 'KT');
let oTotal = 0, oBefore = 0, oAfter = 0;
for (const [, l] of others) for (const d of l.dirs) for (const s of d.stops) {
  oTotal++;
  if (preCoord.has(s)) oBefore++;
  if (hasCoord(s)) oAfter++;
}
console.log(`其余线路：站点引用 ${oTotal}，补前有坐标 ${(100 * oBefore / oTotal).toFixed(1)}%，补后 ${(100 * oAfter / oTotal).toFixed(2)}%`);

if (!DRY) {
  const stamp = new Date().toISOString().slice(0, 10);
  const bak = path.join(DATA, `index.backup-${stamp}.json`);
  if (!fs.existsSync(bak)) {
    fs.copyFileSync(idxPath, bak);
    console.log('backup ->', bak);
  }
  fs.writeFileSync(idxPath, JSON.stringify(idx));
  console.log('written', idxPath, fs.statSync(idxPath).size, 'bytes');
} else {
  console.log('(dry run, 未写入)');
}
