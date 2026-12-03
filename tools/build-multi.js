'use strict';
/**
 * 多来源数据打包：把每家运营商的站点 / 线路 / 线路走向 / 车队合并进
 * data/sources.json，再由 tools/build-web.js 内联进 index.html。
 *
 * 数据源：
 *   delijn  data/index.json + data/fleet.json + data/details.json（已抓好的 De Lijn）
 *   tec/stib/sncb  temp gtfs/<id>/ 下解压出的 GTFS 静态文件
 *   ovapi   gtfs/nl/ 全国 GTFS 切片（stops/routes/trips） + nl-stopids.json + nl-shapes.json
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const TMP = 'C:/Users/PHANT/Documents/Trae-CN/temp_20261105_02';

function csvLine(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
    else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur); return out;
}
function readCSV(file) {
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) return null;
  const txt = fs.readFileSync(file, 'utf8');
  const lines = txt.split(/\r?\n/).filter((l) => l.length);
  const head = csvLine(lines[0]);
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const a = csvLine(lines[i]);
    const o = {};
    for (let j = 0; j < head.length; j++) o[head[j]] = a[j] || '';
    rows.push(o);
  }
  return rows;
}
const r5 = (v) => Math.round(Number(v) * 1e5) / 1e5;

/* 通用 GTFS 静态 → 紧凑结构 */
function buildFromGTFS(dir, opts) {
  opts = opts || {};
  const stops = readCSV(path.join(dir, 'stops.txt')) || [];
  const routes = readCSV(path.join(dir, 'routes.txt')) || [];
  const trips = readCSV(path.join(dir, 'trips.txt')) || [];
  const shapes = opts.shapeFile ? readCSV(path.join(dir, 'shapes.txt')) : null;

  const stopMap = {};
  const allowed = opts.stopIds ? new Set(opts.stopIds.map(String)) : null;
  for (const s of stops) {
    if (allowed && !allowed.has(String(s.stop_id))) continue;
    if (!s.stop_lat || !s.stop_lon) continue;
    if (s.location_type && Number(s.location_type) >= 2) continue;   // 去掉 entrance/boarding area
    stopMap[String(s.stop_id).replace(/^gs:[^:]+:/, '')] = [s.stop_name || ('站 ' + s.stop_id), '', r5(s.stop_lat), r5(s.stop_lon)];
  }

  // 只保留指定 agency_id / route_id 的线路/行程/走向（如荷兰全国包里混有 De Lijn、NS 等，必须按来源隔离）
  const agencySet = opts.agencies ? new Set(opts.agencies) : null;
  const routeIdSet = opts.routeIds ? new Set(opts.routeIds) : null;
  const routeAllow = (agencySet || routeIdSet)
    ? new Set(routes.filter((r) => (agencySet && agencySet.has(r.agency_id)) || (routeIdSet && routeIdSet.has(r.route_id))).map((r) => r.route_id))
    : null;

  // 每条线路：短名 + 主要终点 + 该线路的 shape 列表
  const byRoute = {};
  for (const t of trips) {
    const rid = t.route_id;
    if (routeAllow && !routeAllow.has(rid)) continue;
    const b = byRoute[rid] || (byRoute[rid] = { heads: {}, dirs: {}, shapes: {} });
    if (t.trip_headsign) b.heads[t.trip_headsign] = (b.heads[t.trip_headsign] || 0) + 1;
    if (t.shape_id) b.shapes[t.shape_id] = (b.shapes[t.shape_id] || 0) + 1;
  }
  const routeMap = {};
  for (const r of routes) routeMap[r.route_id] = r;

  const lines = {}, lineShapes = {};
  let shapeKeep = 0;
  const shapesOut = {};
  for (const [rid, b] of Object.entries(byRoute)) {
    const r = routeMap[rid];
    if (!r) continue;
    const heads = Object.entries(b.heads).sort((x, y) => y[1] - x[1]).map((x) => x[0]).slice(0, 2);
    lines[rid] = [r.route_short_name || r.route_long_name || rid, heads.slice(0, 1).join('|'), []];
    const sh = Object.entries(b.shapes).sort((x, y) => y[1] - x[1]).map((x) => x[0]).slice(0, opts.maxShapesPerRoute || 3);
    if (sh.length) { lineShapes[rid] = sh; shapeKeep += sh.length; }
    lines[rid].push(Number(r.route_type) >= 0 ? Number(r.route_type) : 3);
  }
  if (shapes) {
    const want = new Set(Object.values(lineShapes).flat());
    const pts = {};
    for (const s of shapes) {
      if (!want.has(s.shape_id)) continue;
      const arr = pts[s.shape_id] || (pts[s.shape_id] = []);
      const p = [r5(s.shape_pt_lat), r5(s.shape_pt_lon)];
      const last = arr[arr.length - 1];
      if (last && Math.abs(last[0] - p[0]) < 1e-5 && Math.abs(last[1] - p[1]) < 1e-5) continue;
      arr.push(p);
    }
    for (const [sid, arr] of Object.entries(pts)) {
      const cap = opts.maxPts || 160;
      const step = Math.ceil(arr.length / cap);
      shapesOut[sid] = step > 1 ? arr.filter((_, i) => i % step === 0 || i === arr.length - 1) : arr;
    }
  }
  return { stops: stopMap, lines, lineShapes, shapes: shapesOut };
}

const out = {};

/* ---------- De Lijn ---------- */
(function delijn() {
  const idx = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'index.json'), 'utf8'));
  const fleet = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'fleet.json'), 'utf8'));
  const models = fs.existsSync(path.join(ROOT, 'data', 'models.json'))
    ? JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'models.json'), 'utf8')) : {};
  const details = fs.existsSync(path.join(ROOT, 'data', 'details.json'))
    ? JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'details.json'), 'utf8')) : {};
  const srcKind = {};
  for (const s of fleet.sources || []) {
    const m = /list\.php\?(did|cid)=(\d+)/.exec(s.url || '');
    if (m) srcKind[`${s.site || ''}|${m[2]}`] = m[1];
  }
  const stops = {};
  for (const [id, s] of Object.entries(idx.stops)) {
    if (!s || !s.n) continue;
    stops[id] = [s.n, s.p || '', s.lat || 0, s.lon || 0];
  }
  const lines = {};
  for (const [lineId, l] of Object.entries(idx.lines)) {
    lines[lineId] = [l.nr, [...new Set(l.dirs.map((d) => d.dest).filter(Boolean))].join('|'),
      l.dirs.map((d) => [d.dest || '', d.stops || []]),
      (l.dirs[0] && l.dirs[0].type) || (/\bKT|T\d/.test(l.nr || '') ? 0 : 3)];
  }
  const fleetCompact = {}, modelIds = {};
  for (const [no, arr] of Object.entries(fleet.vehicles)) {
    const v = arr[0] || {};
    const k = v.site === 'busphoto' ? (srcKind[`busphoto|${v.did}`] === 'cid' ? 2 : 1) : 3;
    const d = details[no] || {};
    fleetCompact[no] = [v.model || '', v.plate || '', v.url || '', v.p || '', v.depot || '', v.city || '', v.did || 0, k,
      d.y || '', d.s || '', d.c || ''];
    if (v.model && models[v.model]) modelIds[v.model] = models[v.model];
  }
  out.delijn = {
    id: 'delijn', label: 'De Lijn', region: '比利时 · 佛兰德斯',
    rt: { kind: 'json-tu', url: 'https://api-management-discovery-production.azure-api.net/api/gtfs/feed/delijn/rt/trip-update' },
    caps: { fleet: true, gps: false, trip: true, models: true, stops: true, lines: true, counting: 'daily' },
    note: '实时接口不含车辆 GPS，位置取「下一站站台坐标」。',
    stops, lines, shapes: {}, lineShapes: {},
    fleet: fleetCompact, modelIds, tramModels: ['Hermelijn', 'Albatros', 'PCC', 'Urbos'],
    builtAt: idx.builtAt, fleetBuiltAt: fleet.fetchedAt || '', coverage: fleet.coverage || null,
    sources: fleet.sources || [],
  };
})();

/* ---------- TEC / STIB / SNCB ---------- */
for (const [id, label, region, note] of [
  ['tec', 'TEC', '比利时 · 瓦隆', 'Vehicle Positions 为 JSON，含车队号与真实坐标。'],
  ['stib', 'STIB', '比利时 · 布鲁塞尔', '该来源不提供车队号：只能按「线路 + 所在站点路段」粗定位。'],
  ['sncb', 'SNCB', '比利时 · 铁路', '该来源不提供车号与车辆位置：只有到站与延误。'],
]) {
  const dir = path.join(TMP, 'gtfs', id);
  if (!fs.existsSync(path.join(dir, 'stops.txt'))) { console.log('skip', id, '(静态文件未就绪)'); continue; }
  const g = buildFromGTFS(dir, { shapeFile: id !== 'tec', maxShapesPerRoute: id === 'tec' ? 1 : 2, maxPts: 110 });
  if (id === 'tec') {
    // TEC 的 shapes.txt 太大，单独用 Range 流式抽出并过滤过（见 tec-shapes.js）
    const sf = path.join(TMP, 'tec-shapes.json');
    if (fs.existsSync(sf)) {
      const all = JSON.parse(fs.readFileSync(sf, 'utf8'));
      const want = new Set(Object.values(g.lineShapes).flat());
      const kept = {};
      for (const sid of Object.keys(all)) if (want.has(sid)) kept[sid] = all[sid];
      g.shapes = kept;
      // 丢掉没有走向的引用，避免页面以为有 shapes 却画不出来
      for (const rid of Object.keys(g.lineShapes)) g.lineShapes[rid] = g.lineShapes[rid].filter((s) => kept[s]);
      for (const rid of Object.keys(g.lineShapes)) if (!g.lineShapes[rid].length) delete g.lineShapes[rid];
    }
  }
  let caps = { fleet: false, gps: false, trip: false, models: false, stops: true, lines: true, counting: 'none' };
  let rt = { kind: 'none', url: '' };
  if (id === 'tec') {
    caps = { fleet: true, gps: true, trip: true, models: false, stops: true, lines: true, counting: 'none' };
    rt = { kind: 'json-vp-tu', url: 'https://api-management-discovery-production.azure-api.net/api/gtfs/feed/tec/rt/vehicle-position',
           tu: 'https://api-management-discovery-production.azure-api.net/api/gtfs/feed/tec/rt/trip-update' };
  } else if (id === 'stib') {
    caps = { fleet: false, gps: false, trip: false, models: false, stops: true, lines: true, counting: 'none' };
    rt = { kind: 'json-stib-vp', url: 'https://api-management-discovery-production.azure-api.net/api/datasets/stibmivb/rt/VehiclePositions' };
  } else if (id === 'sncb') {
    caps = { fleet: false, gps: false, trip: true, models: false, stops: true, lines: true, counting: 'none' };
    rt = { kind: 'json-sncb-tu', url: 'https://api-management-discovery-production.azure-api.net/api/gtfs/feed/nmbssncb/rt/trip-update' };
  }
  out[id] = { id, label, region, note, rt, caps, stops: g.stops, lines: g.lines, lineShapes: g.lineShapes, shapes: g.shapes,
    fleet: {}, modelIds: {}, tramModels: [] };
  console.log(id, 'stops', Object.keys(g.stops).length, 'lines', Object.keys(g.lines).length, 'shapes', Object.keys(g.shapes).length);
}

/* ---------- OVapi（荷兰） ---------- */
(function ovapi() {
  const dir = path.join(TMP, 'gtfs', 'nl');
  if (!fs.existsSync(path.join(dir, 'stops.txt'))) { console.log('skip ovapi'); return; }
  const allowed = fs.existsSync(path.join(TMP, 'nl-stopids.json'))
    ? JSON.parse(fs.readFileSync(path.join(TMP, 'nl-stopids.json'), 'utf8')) : null;
  // 阿纳姆（Breng/RRReis 品牌）单独补：全国扫描的站点集合没有覆盖到阿纳姆市域
  const arnStops = fs.existsSync(path.join(TMP, 'nl-arnhem-stops.json'))
    ? JSON.parse(fs.readFileSync(path.join(TMP, 'nl-arnhem-stops.json'), 'utf8')) : [];
  const arnRoutes = fs.existsSync(path.join(TMP, 'nl-arnhem-routes.json'))
    ? JSON.parse(fs.readFileSync(path.join(TMP, 'nl-arnhem-routes.json'), 'utf8')) : [];
  const stopIds = allowed ? [...new Set([...allowed.map(String), ...arnStops.map(String)])] : null;
  const AGENCIES = ['ARR', 'BRAVO:ARR', 'CXX', 'BRAVO:CXX', 'EBS', 'GVB', 'HTM', 'QBUZZ', 'RET', 'BRENG'];
  const g = buildFromGTFS(dir, { shapeFile: false, maxShapesPerRoute: 2, stopIds, agencies: AGENCIES, routeIds: arnRoutes });
  const arnRouteSet = new Set(arnRoutes);
  // 用单独抓好的 shapes（按 shape_id）
  let shapes = {}, lineShapes = {};
  if (fs.existsSync(path.join(TMP, 'nl-shapes.json'))) {
    shapes = JSON.parse(fs.readFileSync(path.join(TMP, 'nl-shapes.json'), 'utf8'));
    if (fs.existsSync(path.join(TMP, 'nl-shapes-arnhem.json'))) {
      Object.assign(shapes, JSON.parse(fs.readFileSync(path.join(TMP, 'nl-shapes-arnhem.json'), 'utf8')));
    }
    // 每条线路保留 1 条走向；阿纳姆线路保留 2 条（去/回方向可区分）
    for (const [rid, arr] of Object.entries(g.lineShapes)) lineShapes[rid] = arr.slice(0, arnRouteSet.has(rid) ? 2 : 1);
    // 只保留被线路引用的 shape，并把折线压到 ~50 个点（可读但不臃肿）
    const want = new Set(Object.values(lineShapes).flat());
    for (const sid of Object.keys(shapes)) {
      if (!want.has(sid)) { delete shapes[sid]; continue; }
      const arr = shapes[sid];
      if (arr.length > 50) {
        const step = Math.ceil(arr.length / 50);
        shapes[sid] = arr.filter((_, i) => i % step === 0 || i === arr.length - 1);
      }
    }
    // 没抽到走向的阿纳姆线路：不要留下悬空引用
    for (const rid of Object.keys(lineShapes)) {
      lineShapes[rid] = lineShapes[rid].filter((s) => shapes[s]);
      if (!lineShapes[rid].length) delete lineShapes[rid];
    }
  }
  out.ovapi = {
    id: 'ovapi', label: 'OVapi', region: '荷兰 · 全国（8 家运营商，含阿纳姆 Breng）',
    rt: { kind: 'pb-vp', url: 'https://gtfs.ovapi.nl/nl/vehiclePositions.pb' },
    caps: { fleet: true, gps: true, trip: false, models: false, stops: true, lines: true, counting: 'throttle' },
    note: '车辆位置是真实 GPS；该来源没有本地车队库（未建 busphoto 索引），只显示 feed 里的车队号与线路。',
    stops: g.stops, lines: g.lines, lineShapes, shapes, fleet: {}, modelIds: {}, tramModels: [],
  };
  console.log('ovapi stops', Object.keys(g.stops).length, 'lines', Object.keys(g.lines).length, 'shapes', Object.keys(shapes).length);
})();

fs.writeFileSync(path.join(ROOT, 'data', 'sources.json'), JSON.stringify(out));
const sz = (o) => (Buffer.byteLength(JSON.stringify(o)) / 1024).toFixed(0);
for (const [k, v] of Object.entries(out)) {
  console.log(`${k}: stops ${Object.keys(v.stops).length}(${sz(v.stops)}KB) lines ${Object.keys(v.lines).length}(${sz(v.lines)}KB) shapes ${Object.keys(v.shapes).length}(${sz(v.shapes)}KB)`);
}
console.log('total', sz(out) + 'KB');
