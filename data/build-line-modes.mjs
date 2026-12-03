// 从 GTFS routes.txt 建立线路类型（tram/bus），并写回 index.json 的每条线路（字段 m）。
// 车型级类型用车队库 depot 的 tram/Kusttram 标注推断（GTFS 无车型字段），写入 model-modes.json。
// 用法：node build-line-modes.mjs [--cache=DIR] [--dry]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => {
  const hit = process.argv.slice(2).find((a) => a.startsWith('--' + name + '='));
  return hit ? hit.split('=').slice(1).join('=') : def;
};
const CACHE = arg('cache', path.join(HERE, '.gtfs-cache'));
const DRY = process.argv.includes('--dry');
const INDEX = path.join(HERE, 'index.json');
const FLEET = path.join(HERE, 'fleet.json');
const ABBR = path.join(HERE, 'model-abbr.json');
const ROUTES = path.join(CACHE, 'gtfs-routes.txt');

// GTFS route_type → 类型；0=有轨/轻轨，3=公交；其它值会进 otherTypes 供报告
const MODE_OF = { 0: 'tram', 1: 'metro', 2: 'rail', 3: 'bus', 4: 'ferry', 5: 'cable', 6: 'cable', 7: 'funicular', 11: 'trolleybus', 12: 'monorail' };

function csvLine(line) {
  // routes.txt 由 De Lijn 导出，字段内无逗号/引号；仍按引号规则兜底
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { out.push(cur); cur = ''; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

const routesRaw = fs.readFileSync(ROUTES, 'utf8').split(/\r?\n/).filter(Boolean);
const head = csvLine(routesRaw[0]);
const iId = head.indexOf('route_id'), iType = head.indexOf('route_type');
const routeMode = new Map();
const otherTypes = new Map();
for (const line of routesRaw.slice(1)) {
  const c = csvLine(line);
  const id = c[iId], t = c[iType];
  routeMode.set(id, MODE_OF[t] || 'type' + t);
  if (!MODE_OF[t]) otherTypes.set(t, (otherTypes.get(t) || 0) + 1);
}

const idxRaw = fs.readFileSync(INDEX, 'utf8');
const idx = JSON.parse(idxRaw);
const sizeBefore = idxRaw.length;
const lineModes = {};
let matchedDirs = 0, missingDirs = 0, unknownLines = 0;
const missingIds = new Set();
for (const [lineId, L] of Object.entries(idx.lines)) {
  const counts = new Map();
  for (const d of L.dirs) {
    const m = routeMode.get('gr:delijn:' + d.id);
    if (!m) { missingDirs++; missingIds.add(d.id); continue; }
    matchedDirs++;
    counts.set(m, (counts.get(m) || 0) + 1);
  }
  if (!counts.size) { unknownLines++; continue; }
  const best = [...counts].sort((a, b) => b[1] - a[1] || (a[0] === 'tram' ? -1 : 1))[0][0];
  lineModes[lineId] = best;
  L.m = best;
}
const indexOut = JSON.stringify(idx);
const sizeAfter = indexOut.length;

const sortObj = (o) => Object.fromEntries(Object.entries(o).sort((a, b) => a[0].localeCompare(b[0])));
const lineModesOut = JSON.stringify(sortObj(lineModes));

// 车型级：De Lijn 车队记录里，depot 带 tram/Kusttram 标记的即该网络的有轨车型
const fleet = JSON.parse(fs.readFileSync(FLEET, 'utf8')).vehicles;
const abbr = JSON.parse(fs.readFileSync(ABBR, 'utf8')).abbr;
const models = new Map();
for (const arr of Object.values(fleet)) {
  for (const r of arr) {
    if (!/^De Lijn/.test(r.depot || '')) continue;
    const o = models.get(r.model) || { tram: 0, bus: 0 };
    if (/tram|kusttram/i.test(r.depot)) o.tram++; else o.bus++;
    models.set(r.model, o);
  }
}
const modelModes = {};
for (const [name, o] of models) modelModes[name] = o.tram > 0 ? 'tram' : 'bus';
for (const name of Object.keys(abbr)) if (!(name in modelModes)) modelModes[name] = 'bus';
const modelModesOut = JSON.stringify(sortObj(modelModes));

if (!DRY) {
  fs.writeFileSync(INDEX, indexOut);
  fs.writeFileSync(path.join(HERE, 'line-modes.json'), lineModesOut);
  fs.writeFileSync(path.join(HERE, 'model-modes.json'), modelModesOut);
}

const lineTram = Object.values(lineModes).filter((m) => m === 'tram').length;
const modelTram = Object.values(modelModes).filter((m) => m === 'tram').length;
console.log('routes', routeMode.size, 'types', JSON.stringify([...otherTypes]));
console.log('lines', Object.keys(idx.lines).length, 'matchedDirs', matchedDirs, 'missingDirs', missingDirs, 'missingIds', [...missingIds].join(','));
console.log('lineModes', Object.keys(lineModes).length, 'tram', lineTram, 'bus', lineModes && Object.keys(lineModes).length - lineTram, 'unknownLines', unknownLines);
console.log('modelModes', Object.keys(modelModes).length, 'tram', modelTram, 'bus', Object.keys(modelModes).length - modelTram);
console.log('index', sizeBefore, '->', sizeAfter, '(+' + (sizeAfter - sizeBefore) + ' B)');
console.log('line-modes.json', Buffer.byteLength(lineModesOut), 'B; model-modes.json', Buffer.byteLength(modelModesOut), 'B');
const samp = ['1001', '1004', '1006', '1010', '2042', '5500', '5501'];
console.log('samples', samp.map((k) => k + (idx.lines[k] ? '(' + idx.lines[k].nr + '/' + idx.lines[k].ta + ')=' + idx.lines[k].m : '=缺失')).join(' '));
console.log('MGT6', Object.entries(modelModes).filter(([k]) => /MGT6/i.test(k)).map(([k, v]) => k + '=' + v).join(' | '));
if (DRY) console.log('(dry run，未写文件)');
