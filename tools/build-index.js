'use strict';
/**
 * 构建站点/线路索引：从 De Lijn 官网（www.delijn.be）逐条线路抓取，
 * 得到「线路号 ↔ 内部 lineId ↔ 线路方向 ↔ 途经站点（含站名/城市/坐标）」。
 *
 * 用法:
 *   node tools/build-index.js                 # 自动从实时 feed 里发现所有正在跑的 lineId
 *   node tools/build-index.js 4440 1912 ...   # 指定内部 lineId
 *   node tools/build-index.js --force         # 忽略已有缓存重新抓
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const LINES = path.join(DATA, 'lines');
const FEED_URL = 'https://api-management-discovery-production.azure-api.net/api/gtfs/feed/delijn/rt/trip-update';

const args = process.argv.slice(2);
const force = args.includes('--force');
const idsFileIdx = args.indexOf('--ids-file');
const idsFile = idsFileIdx >= 0 ? args[idsFileIdx + 1] : null;
const listArgs = args.filter((a, i) => !a.startsWith('--') && !(idsFileIdx >= 0 && i === idsFileIdx + 1));

function today() {
  return new Date().toISOString().slice(0, 10);
}

function pickState(states, date) {
  if (!Array.isArray(states) || !states.length) return null;
  const valid = states.filter((s) => (!s.validFrom || s.validFrom <= date) && (!s.validTo || s.validTo >= date));
  if (valid.length) return valid[0];
  // 都不在当前有效期时，退化为最近生效的一条
  return states.slice().sort((a, b) => (b.validFrom || '').localeCompare(a.validFrom || ''))[0];
}

// ---- 站台合并：同一物理站的多个站台在站序里只保留一条，站台号写入 dir.pc ----
const PLATFORM_RE = /\s+(?:tram)?perron\s*([0-9]+)\s*$/i;
const MERGE_RADIUS_M = 50;

function distM(a, b) {
  if (!a || !b || a.lat == null || a.lon == null || b.lat == null || b.lon == null) return Infinity;
  const RAD = Math.PI / 180;
  const la = (a.lat + b.lat) / 2 * RAD;
  const dx = (a.lon - b.lon) * RAD * Math.cos(la) * 6371000;
  const dy = (a.lat - b.lat) * RAD * 6371000;
  return Math.hypot(dx, dy);
}

function baseStopName(name) {
  return String(name || '')
    .replace(PLATFORM_RE, '')
    .replace(/\s*\([^)]*\)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 输入一个方向的 stops（ID 数组）与站点元数据表，返回合并后的 stops 和站台副字段。
 * 合并条件：基础站名相同 + 距离 ≤ 50 m + 其中至少一条带「perron N」后缀。
 * 保留无站台后缀的那条；只有站台后缀时保留第一条。被合并的站台号汇总到 pc[保留ID]。
 */
function mergePlatformStops(stops, meta) {
  const rows = (stops || []).map((id, i) => {
    const m = meta[String(id)] || {};
    const pm = PLATFORM_RE.exec(String(m.n || ''));
    return {
      id: String(id),
      i,
      base: baseStopName(m.n),
      code: pm ? pm[1] : null,
      lat: m.lat,
      lon: m.lon,
    };
  });
  const dead = new Map();
  for (let i = 0; i < rows.length; i++) {
    if (dead.has(rows[i].id)) continue;
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i];
      const b = rows[j];
      if (dead.has(b.id) || !a.base || a.base !== b.base) continue;
      if (!a.code && !b.code) continue;
      if (distM(a, b) > MERGE_RADIUS_M) continue;
      const keep = !a.code && b.code ? a : !b.code && a.code ? b : a;
      const drop = keep === a ? b : a;
      const codes = keep.__codes || (keep.code ? [keep.code] : []);
      for (const c of (drop.__codes || (drop.code ? [drop.code] : []))) {
        if (!codes.includes(c)) codes.push(c);
      }
      keep.__codes = codes;
      dead.set(drop.id, keep.id);
    }
  }
  const pc = {};
  const out = [];
  for (const r of rows) {
    if (dead.has(r.id)) continue;
    out.push(r.id);
    if (r.__codes && r.__codes.length) pc[r.id] = r.__codes.join(',');
  }
  return { stops: out, pc };
}

function parseNextData(html) {
  const i = html.indexOf('id="__NEXT_DATA__"');
  if (i < 0) throw new Error('no __NEXT_DATA__');
  const start = html.indexOf('>', i) + 1;
  const end = html.indexOf('</script>', start);
  return JSON.parse(html.slice(start, end));
}

async function fetchLine(lineId) {
  const url = `https://www.delijn.be/nl/lijnen/${lineId}/`;
  const r = await getText(url, { timeout: 40000 });
  if (r.status !== 200) throw new Error('HTTP ' + r.status);
  const p = parseNextData(r.text).props.pageProps;
  if (p.lineNotFound) throw new Error('lineNotFound');
  const date = today();
  const dirs = [];
  for (const d of [...(p.lineDirections || []), ...(p.flexLineDirections || [])]) {
    const st = pickState(d.states, date);
    if (!st || !st.line) continue;
    dirs.push({
      id: d.id,
      code: st.directionCode != null ? String(st.directionCode) : (d.directionCode != null ? String(d.directionCode) : ''),
      dest: st.destination || '',
      nr: st.line.publicLineNr,
      ta: st.line.transportAuthority || '',
      svc: st.line.serviceType || '',
      // servedStops 只有同名站台等少量条目；完整的途经站点在 states[].servedStopIds
      stops: st.servedStopIds && st.servedStopIds.length ? st.servedStopIds : (d.servedStops || []).map((s) => s.id),
    });
  }
  const stops = {};
  for (const d of [...(p.lineDirections || []), ...(p.flexLineDirections || [])]) {
    for (const s of d.servedStops || []) {
      stops[s.id] = {
        n: s.longDescription || s.place && s.place.description || s.id,
        p: s.municipality && s.municipality.description || '',
        lat: s.coordinate && s.coordinate.latitude,
        lon: s.coordinate && s.coordinate.longitude,
      };
    }
  }
  return { lineId: String(p.id || lineId), url, date, dirs, stops };
}

async function discoverLineIds() {
  const cachePath = path.join(DATA, 'rt.json');
  let text;
  if (fs.existsSync(cachePath) && Date.now() - fs.statSync(cachePath).mtimeMs < 10 * 60 * 1000) {
    text = fs.readFileSync(cachePath, 'utf8');
  } else {
    console.log('下载实时 feed 以发现 lineId ...');
    const r = await getText(FEED_URL, { timeout: 240000, accept: 'application/json' });
    if (r.status !== 200) throw new Error('feed HTTP ' + r.status);
    text = r.text;
    fs.writeFileSync(cachePath, text);
  }
  const feed = JSON.parse(text);
  const ids = new Set();
  for (const e of feed.entity || []) {
    const tid = e.tripUpdate && e.tripUpdate.trip && e.tripUpdate.trip.tripId;
    if (!tid) continue;
    const m = /^gt:delijn:([0-9]+)_/.exec(tid);
    if (m) ids.add(m[1]);
  }
  return [...ids];
}

(async () => {
  fs.mkdirSync(LINES, { recursive: true });
  let lineIds = listArgs;
  if (idsFile) lineIds = fs.readFileSync(idsFile, 'utf8').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (!lineIds.length) {
    console.log('发现 lineId ...');
    lineIds = await discoverLineIds();
  }
  console.log(`共 ${lineIds.length} 条内部 lineId 待抓取`);

  const done = [];
  for (const id of lineIds) {
    const out = path.join(LINES, id + '.json');
    if (!force && fs.existsSync(out)) {
      done.push(JSON.parse(fs.readFileSync(out, 'utf8')));
      continue;
    }
    try {
      const info = await fetchLine(id);
      fs.writeFileSync(out, JSON.stringify(info));
      done.push(info);
      process.stdout.write(`  ok ${id} -> ${info.dirs.map((d) => d.nr).filter(Boolean)[0] || '?'}\n`);
    } catch (e) {
      process.stdout.write(`  skip ${id} (${e.message})\n`);
      fs.writeFileSync(path.join(DATA, 'build-errors.log'), `${new Date().toISOString()} ${id} ${e.message}\n`, { flag: 'a' });
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  const indexPath = path.join(DATA, 'index.json');
  // 站点元数据由 backfill-stops.mjs 维护；重建时保留已有条目，线路页只补缺
  let prevStops = {};
  try {
    prevStops = JSON.parse(fs.readFileSync(indexPath, 'utf8')).stops || {};
  } catch (e) {
    prevStops = {};
  }

  const index = { builtAt: new Date().toISOString(), source: 'www.delijn.be', date: today(), lines: {}, stops: { ...prevStops } };
  for (const info of done) {
    for (const id in info.stops) {
      if (!index.stops[id] || index.stops[id].lat == null) index.stops[id] = info.stops[id];
    }
    const nr = info.dirs.find((d) => d.nr) || { nr: '?', ta: '', svc: '' };
    index.lines[info.lineId] = {
      nr: nr.nr,
      ta: nr.ta,
      svc: nr.svc,
      dirs: info.dirs.map((d) => {
        const merged = mergePlatformStops(d.stops, index.stops);
        const dir = { id: d.id, code: d.code, dest: d.dest, stops: merged.stops };
        if (Object.keys(merged.pc).length) dir.pc = merged.pc;
        return dir;
      }),
    };
  }
  fs.writeFileSync(indexPath, JSON.stringify(index));
  const kb = (Buffer.byteLength(JSON.stringify(index)) / 1024).toFixed(0);
  console.log(`完成：${Object.keys(index.lines).length} 条线路 / ${Object.keys(index.stops).length} 个站点，data/index.json ${kb}KB`);
})();
