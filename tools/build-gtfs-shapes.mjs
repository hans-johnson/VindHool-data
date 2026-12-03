#!/usr/bin/env node
/**
 * 从三家官方 GTFS 静态包重建 TEC / STIB 的线路几何（SNCB 官方包没有 shapes.txt，跳过）。
 *
 * 背景（2026-11-09 用户反馈「TEC 线路几何不对 / STIB 线路很长但前面一大段没站」）：
 *   ① 官方 shapes.txt **不是按轨迹顺序排列**：TEC 是按经纬度排序，STIB 同一个 shape_id 里
 *      混着多段 sequence 族。旧脚本把「文件行序」当轨迹顺序，画出一排横穿地图的长直线。
 *   ② TEC 的 shape_pt_sequence 编码是 `族号*10000 + 点序`：一条 6 路被切成 36 个族
 *      （10001…10136 / 20001… / … / 360001…），必须**按族号升序、族内按点序**接起来，
 *      才是官方完整轨迹；把每个族当独立折线会得到 30 多条碎线，端点全都对不上站点。
 *   ③ STIB 新旧 GTFS 包 route_id 编号含义不同，必须过 gtfs-common 的 routeIdAlias()。
 *
 * 做法：族间按端点距离（≤800 m）连成完整链 → 每条链抽稀到 ≤160 点 → 按「该方向站序
 * 到折线的平均距离」给每个方向挑最贴合的一条 → **只输出被选中的链**（否则会有 68 MB 碎线）。
 *
 * 输出 data/line-shapes.json：
 *   { tec:  { lineShapes: { <lineId>: [<key 方向0>, <key 方向1>] }, shapes: { <key>: [[lat,lon],…] } },
 *     stib: { … } }
 * tools/build-web.js 用它整体替换 sources.json 里那份乱序的 shapes / lineShapes。
 *
 * 用法： node --max-old-space-size=4096 tools/build-gtfs-shapes.mjs [--src=tec] [--dry]
 */
import fs from 'fs';
import path from 'path';
import { ROOT, csvCells, idx, sourceFiles, routeIdAlias } from './gtfs-common.mjs';

const OUT = path.join(ROOT, 'data', 'line-shapes.json');
const SEQ_FILE = path.join(ROOT, 'data', 'line-sequences.json');
const SRC_FILE = path.join(ROOT, 'data', 'sources.json');
const argv = process.argv.slice(2);
const only = (argv.find((a) => a.startsWith('--src=')) || '').slice(6);
const dry = argv.includes('--dry');
const SRCS = only ? [only] : ['tec', 'stib', 'sncb'];
const MAX_PTS = 160;           // 每条折线最多点数
const MAX_SHAPES_PER_LINE = 8; // 每条线路最多考察的 shape_id 数
const CHAIN_M = 800;           // 族间允许的连接距离（米）

const distM = (a, b) => {
  const R = 111320, m = ((a[0] + b[0]) / 2) * Math.PI / 180;
  return Math.hypot((a[0] - b[0]) * R, (a[1] - b[1]) * R * Math.cos(m));
};
/** 点到折线的最近距离（米）：等距圆柱近似，城市尺度足够 */
function polyDistM(c, poly) {
  const R = 111320, cos = Math.cos(c[0] * Math.PI / 180);
  const cx = c[1] * R * cos, cy = c[0] * R;
  let best = Infinity;
  for (let i = 0; i < poly.length - 1; i++) {
    const ax = poly[i][1] * R * cos - cx, ay = poly[i][0] * R - cy;
    const bx = poly[i + 1][1] * R * cos - cx, by = poly[i + 1][0] * R - cy;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy || 1;
    let t = -(ax * dx + ay * dy) / l2;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const d = Math.hypot(ax + dx * t, ay + dy * t);
    if (d < best) best = d;
  }
  return best;
}
function stopCoord(stops, id) {
  const v = stops[String(id)];
  if (!v) return null;
  const la = +v[2], lo = +v[3];
  return (isFinite(la) && isFinite(lo) && !(la === 0 && lo === 0)) ? [la, lo] : null;
}
/** 折线里任何 >maxM 的相邻点跳距都切开：那些是拼接/抽稀留下的假直线，不能画。
    返回的每一段内部连续，页面画出来就不会出现「一大段没有站点的长直线」。 */
function splitJumps(pts, maxM) {
  const out = []; let cur = [];
  for (const p of pts) {
    if (cur.length && distM(cur[cur.length - 1], p) > maxM) {
      if (cur.length >= 4) out.push(cur);
      cur = [p];
    } else cur.push(p);
  }
  if (cur.length >= 4) out.push(cur);
  return out;
}
/** 抽稀：按「与上一个保留点距离 ≥ STEP_M 才保留」简化，既能压住长直路段的点数，
    又把相邻点间距稳定限制在两步之内（不出现跨城长直连）。曲线多的短线路自动多留点，
    超 MAX_PTS 时用均匀采样兜底。 */
const STEP_M = 220;
function decimate(pts) {
  const raw = [];
  for (const [la, lo] of pts) {
    const p = [Math.round(la * 1e5) / 1e5, Math.round(lo * 1e5) / 1e5];
    const prev = raw[raw.length - 1];
    if (prev && prev[0] === p[0] && prev[1] === p[1]) continue;
    raw.push(p);
  }
  if (raw.length < 2) return null;
  const out = [raw[0]];
  for (let i = 1; i < raw.length - 1; i++) {
    if (distM(out[out.length - 1], raw[i]) >= STEP_M) out.push(raw[i]);
  }
  const tail = raw[raw.length - 1];
  if (distM(out[out.length - 1], tail) > 1) out.push(tail);
  if (out.length < 2) return null;
  if (out.length > MAX_PTS) {
    const step = Math.ceil(out.length / MAX_PTS);
    return out.filter((_, i) => i % step === 0 || i === out.length - 1);
  }
  return out;
}

async function buildOne(src, sources, seqs) {
  const files = sourceFiles(src);
  if (!files.names.has('shapes.txt')) { console.log(`${src}: 官方包没有 shapes.txt，跳过（页面按站序显示站点圆点）`); return null; }
  const alias = await routeIdAlias(files, src);
  const lineIdOf = (rid) => (alias ? alias.get(rid) : rid) || '';
  const sdata = sources[src];
  const lines = sdata.lines || {}, stops = sdata.stops || {};
  const seqTable = seqs[src] || {};

  /* ① trips.txt：线路 → (方向, shape_id) 频次；只保留 sources.json 里存在的线路 */
  const perLine = new Map();
  let th = null, trips = 0;
  for await (const line of files.get('trips.txt')) {
    if (!th) { th = csvCells(line); continue; }
    if (!line.trim()) continue;
    const g = idx(csvCells(line), th);
    const lid = lineIdOf(g('route_id'));
    const sid = String(g('shape_id') || '').trim();
    if (!lid || !sid || !lines[lid]) continue;
    trips += 1;
    let p = perLine.get(lid);
    if (!p) perLine.set(lid, p = { all: new Map(), byDir: new Map() });
    p.all.set(sid, (p.all.get(sid) || 0) + 1);
    const dir = String(g('direction_id') || '').trim();
    if (dir) {
      let dm = p.byDir.get(dir);
      if (!dm) p.byDir.set(dir, dm = new Map());
      dm.set(sid, (dm.get(sid) || 0) + 1);
    }
  }
  const want = new Set();
  const candidates = new Map();
  for (const [lid, p] of perLine) {
    const ranked = [...p.all.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_SHAPES_PER_LINE);
    candidates.set(lid, ranked.map((x) => x[0]));
    for (const [sid] of ranked) want.add(sid);   // ranked 是 [shapeId, count] 对
  }
  console.log(`${src}: 可用线路 ${perLine.size} · 行程 ${trips} · 待读 shape_id ${want.size}`);

  /* ② shapes.txt：按 shape_id + 序列族收点，族内按点序、族间按族号拼回完整轨迹 */
  const families = new Map();  // shapeId → Map(family → [[seq,lat,lon],…])
  let sh = null, shapeRows = 0;
  for await (const line of files.get('shapes.txt')) {
    if (!sh) { sh = csvCells(line); continue; }
    if (!line.trim()) continue;
    const c = csvCells(line), g = idx(c, sh);
    const sid = String(g('shape_id') || '').trim();
    if (!want.has(sid)) continue;
    const la = +g('shape_pt_lat'), lo = +g('shape_pt_lon'), sq = Number(g('shape_pt_sequence')) || 0;
    if (!isFinite(la) || !isFinite(lo) || !(la > -90 && la < 90 && lo > -180 && lo < 180)) continue;
    let fm = families.get(sid); if (!fm) families.set(sid, fm = new Map());
    const fam = Math.floor(sq / 10000);
    let a = fm.get(fam); if (!a) fm.set(fam, a = []);
    a.push([sq, la, lo]);
    shapeRows += 1;
  }
  const chainsByShape = new Map();  // shapeId → [ [lat,lon] … ]（每条链一条）
  for (const [sid, fm] of families) {
    const segs = [...fm.entries()].sort((a, b) => a[0] - b[0])
      .map(([, rows]) => rows.sort((a, b) => a[0] - b[0]).map((r) => [r[1], r[2]]))
      .filter((s) => s.length >= 2);
    const chains = [];
    let cur = [];
    for (const seg of segs) {
      if (cur.length && distM(cur[cur.length - 1], seg[0]) <= CHAIN_M) cur.push(...seg.slice(1));
      else { if (cur.length >= 2) chains.push(cur); cur = seg.slice(); }
    }
    if (cur.length >= 2) chains.push(cur);
    chainsByShape.set(sid, chains);
  }
  /* 抽稀后的整链存成 key。匹配用的就是这整链——方向贴合度只在整链上算，
     切段只影响最终绘制而不影响「方向→链」的选择，从而保住线路覆盖率。
     只在出现 >4km 的明显异常长跳时才切（当前数据无此情况，仅作安全网，
     防止把一整条线路画成一笔画的跨城直线）。 */
  const SPLIT_M = 4000;
  const allShapes = {}, keysOfShape = new Map();
  for (const [sid, chains] of chainsByShape) {
    const ks = [];
    for (const chain of chains) {
      for (const piece of splitJumps(chain, SPLIT_M)) {
        const d = decimate(piece);
        if (!d || d.length < 2) continue;
        const key = `${sid}~${ks.length}`;
        allShapes[key] = d; ks.push(key);
      }
    }
    keysOfShape.set(sid, ks);
  }
  console.log(`${src}: shapes.txt 命中行 ${shapeRows} · 拼出完整链 ${Object.keys(allShapes).length} 条`);

  /* ③ 每个方向按「站序到折线的平均距离」挑最贴合的一条（TEC 一条链常覆盖往返两向，
        端点距离不适用；用站点贴合度才不会选到另一条线路的长直线）。 */
  const lineShapes = {};
  let matched = 0;
  for (const [lid, dirs] of Object.entries(seqTable)) {
    if (!lines[lid] || !Array.isArray(dirs) || !dirs.length) continue;
    const cands = candidates.get(lid);
    if (!cands || !cands.length) continue;
    const keys = [...new Set(cands.flatMap((sid) => keysOfShape.get(sid) || []))];
    if (!keys.length) continue;
    const p = perLine.get(lid);
    const picked = [];
    for (let di = 0; di < Math.min(2, dirs.length); di++) {
      const ids = dirs[di][1] || [];
      const sample = ids.filter((_, i) => i === 0 || i === ids.length - 1
        || i % Math.max(1, Math.ceil(ids.length / 14)) === 0)
        .map((x) => stopCoord(stops, x)).filter(Boolean);
      if (sample.length < 2) { picked.push(null); continue; }
      const dirKey = String(dirs[di][2] == null ? '' : dirs[di][2]).trim();
      const dm = dirKey && p ? p.byDir.get(dirKey) : null;
      let best = null, bestScore = Infinity;
      for (const k of keys) {
        const poly = allShapes[k];
        if (!poly || poly.length < 2) continue;
        let sum = 0, hit = 0;
        for (const cpt of sample) { const d0 = polyDistM(cpt, poly); sum += d0; if (d0 <= 300) hit += 1; }
        /* 既看平均偏离，也看「有多少站真的贴在这条折线上」：切开后的短片段
           不能只因为离某几个站近就中选，否则线路只画半截。 */
        let score = sum / sample.length + (1 - hit / sample.length) * 600;
        /* 该方向 trips 里出现过的 shape 轻微加权（不改变贴合度排序的主次） */
        if (dm && dm.has(k.split('~')[0])) score *= 0.92;
        if (score < bestScore) { bestScore = score; best = k; }
      }
      /* 平均偏离 > 900 m 说明这条链不是本线路的走向，宁可不画（页面退回站序圆点） */
      picked.push(bestScore < 900 ? best : null);
    }
    if (picked.length === 2 && !picked[1] && picked[0]) picked[1] = picked[0];
    if (picked.some(Boolean)) { lineShapes[lid] = picked; matched += 1; }
  }
  /* ④ 只输出被选中的链，避免 68 MB 碎线把单文件网页撑爆 */
  const used = new Set();
  for (const arr of Object.values(lineShapes)) for (const k of arr) if (k) used.add(k);
  const shapes = {};
  for (const k of used) if (allShapes[k]) shapes[k] = allShapes[k];
  console.log(`${src}: 线路几何匹配 ${matched} 条 · 输出折线 ${Object.keys(shapes).length} 段`);
  return { lineShapes, shapes };
}

const sources = JSON.parse(fs.readFileSync(SRC_FILE, 'utf8'));
const seqs = JSON.parse(fs.readFileSync(SEQ_FILE, 'utf8'));
const out = {};
for (const src of SRCS) {
  if (!sources[src]) { console.log(`skip ${src}`); continue; }
  try {
    const r = await buildOne(src, sources, seqs);
    if (r) out[src] = r;
  } catch (e) { console.log(`${src}: 跳过 —— ${e.message}`); }
}
if (!dry) {
  fs.writeFileSync(OUT, JSON.stringify(out));
  console.log(`写出 ${OUT} (${fs.statSync(OUT).size} bytes)`);
  for (const [k, v] of Object.entries(out)) {
    const s = Object.entries(v.lineShapes)[0];
    console.log(`  ${k} 样例 ${s ? s[0] + ' → ' + JSON.stringify(s[1]) : '（无）'}`);
  }
} else console.log('(--dry 未写文件)');
