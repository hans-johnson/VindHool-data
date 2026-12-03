'use strict';
/** 本地站点/线路索引的读取与模糊匹配（数据由 tools/build-index.js 生成） */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const FILE = path.join(ROOT, 'data', 'index.json');

let cache = null;

function load() {
  if (cache) return cache;
  if (!fs.existsSync(FILE)) throw new Error('缺少 data/index.json，先运行: node tools/build-index.js');
  cache = JSON.parse(fs.readFileSync(FILE, 'utf8'));
  return cache;
}

const fold = (s) => String(s || '')
  .toLowerCase()
  .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .replace(/[^a-z0-9 ]/g, ' ')
  .replace(/\s+/g, ' ')
  .trim();

/** 站名模糊搜索：完全匹配 > 前缀 > 包含 */
function findStops(query, limit = 8) {
  const idx = load();
  const q = fold(query);
  if (!q) return [];
  const scored = [];
  for (const [id, s] of Object.entries(idx.stops)) {
    const n = fold(s.n);
    const city = fold(s.p);
    let score = 0;
    if (n === q) score = 100;
    else if (n.startsWith(q)) score = 80;
    else if (n.includes(' ' + q)) score = 65;
    else if (n.includes(q)) score = 50;
    else if (city === q) score = 45;
    else if (city.startsWith(q)) score = 30;
    if (!score) continue;
    // 站名越短越可能是主站
    scored.push({ id, name: s.n, city: s.p || '', lat: s.lat, lon: s.lon, score: score - Math.min(15, n.length / 10) });
  }
  scored.sort((a, b) => b.score - a.score || a.name.length - b.name.length);
  return scored.slice(0, limit);
}

function stopName(id) {
  const s = load().stops[String(id)];
  return s ? s.n : null;
}

function stopCity(id) {
  const s = load().stops[String(id)];
  return s ? s.p : null;
}

/** 由公开线路号找内部 lineId（同一号码可能出现在多个地区） */
function linesByNr(nr) {
  const idx = load();
  const strip = (s) => fold(s).replace(/ /g, '').replace(/^[a-z]+/, '');
  const want = strip(nr);
  const exact = [];
  const loose = [];
  for (const [lineId, l] of Object.entries(idx.lines)) {
    const n = fold(l.nr).replace(/ /g, '');
    if (n === fold(nr).replace(/ /g, '')) exact.push({ lineId, ...l });
    else if (strip(l.nr) === want) loose.push({ lineId, ...l });
  }
  return exact.length ? exact : loose;
}

function lineInfo(lineId) {
  return load().lines[String(lineId)] || null;
}

function lineNr(lineId) {
  const l = lineInfo(lineId);
  return l ? l.nr : '?';
}

/** 行程终点站名：优先用该 trip 最后一个站点的站名，否则退回线路方向里的终点描述 */
function terminusName(lineId, terminusStopId) {
  const n = stopName(terminusStopId);
  if (n) return n;
  const l = lineInfo(lineId);
  if (l && l.dirs.length === 1) return l.dirs[0].dest;
  return `站 ${terminusStopId}`;
}

module.exports = { load, findStops, stopName, stopCity, linesByNr, lineInfo, lineNr, terminusName, FILE };
