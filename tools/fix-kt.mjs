/**
 * 修复 Kusttram（KT）线路数据。
 *
 * 背景：De Lijn 官网把 Kusttram 拆成 3 条记录（5203 / 5500 / 5501），每条只有 1 个方向，
 * 且 dirs[].stops 是「按站号排序的集合」而非真实站序（站点 id 单调递增，但完全不沿线路走）。
 * 结果是搜到 KT 打开后站序乱、点站找不到、还出现多条重复卡。
 *
 * 做法：把 nr=KT/ta=OO 的记录合并为 1 条，保留两条完整方向（stop 数最多的），
 * 用「贪心最近邻」从终点对面的端点出发，沿真实地理位置还原站序（沿海线性线路可靠）。
 *
 * 在 build-index.js 之后运行；每次重建 index.json 后都应重跑本脚本。
 *   node tools/fix-kt.mjs
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const indexPath = path.join(ROOT, 'data', 'index.json');
const idx = JSON.parse(fs.readFileSync(indexPath, 'utf8'));

const dist = (a, b) => {
  const R = 6371000, k = Math.PI / 180;
  const dLat = (b.lat - a.lat) * k;
  const dLon = (b.lon - a.lon) * k * Math.cos(((a.lat + b.lat) / 2) * k);
  return Math.hypot(dLat, dLon) * R;
};

const nameOf = (sid) => (idx.stops[sid] && idx.stops[sid].n) || '';
const coordOf = (sid) => {
  const v = idx.stops[sid];
  return v && v.lat != null && v.lon != null ? { lat: v.lat, lon: v.lon } : null;
};

/** 贪心最近邻还原站序：从「离终点最远的站」起步，链尾自然落在终点站 */
function orderStops(stopIds, destName) {
  const pts = stopIds.map((sid) => {
    const c = coordOf(sid) || { lat: 0, lon: 0 };
    return { sid, lat: c.lat, lon: c.lon, name: nameOf(sid) };
  });
  // 终点站：名字完全等于 dest，否则取包含关系
  let dest = pts.find((p) => p.name === destName) || pts.find((p) => destName && p.name.includes(destName)) || null;
  if (!dest && pts.length) dest = pts[pts.length - 1];
  if (!dest) return stopIds.slice();
  // 起点 = 离终点最远的站
  let start = pts[0], far = -1;
  for (const p of pts) { const d = dist(p, dest); if (d > far) { far = d; start = p; } }
  const out = [start];
  const used = new Set([start.sid]);
  let cur = start;
  while (out.length < pts.length) {
    let best = null, bd = Infinity;
    for (const p of pts) {
      if (used.has(p.sid)) continue;
      const d = dist(cur, p);
      if (d < bd) { bd = d; best = p; }
    }
    if (!best) break;
    out.push(best); used.add(best.sid); cur = best;
  }
  return out.map((p) => p.sid);
}

// 找所有 KT / OO 记录
const ktIds = Object.keys(idx.lines).filter((id) => {
  const l = idx.lines[id];
  return l && String(l.nr || '').toUpperCase() === 'KT' && String(l.ta || '') === 'OO';
});
if (!ktIds.length) { console.log('未找到 KT 记录，跳过。'); process.exit(0); }

// 收集全部方向（每个方向取 stop 数最多的那个）
let dirs = [];
for (const id of ktIds) {
  for (const d of (idx.lines[id].dirs || [])) {
    dirs.push({ fromLineId: id, id: d.id, code: d.code, dest: d.dest, stops: (d.stops || []).slice() });
  }
}
// 按站数降序，取前两条「完整方向」（去重同 id）
dirs.sort((a, b) => b.stops.length - a.stops.length);
const seenDir = new Set();
const keep = [];
for (const d of dirs) {
  if (seenDir.has(d.id)) continue;
  seenDir.add(d.id);
  keep.push(d);
  if (keep.length === 2) break;
}
// 若只有一个方向，就只保留它
const finalDirs = keep.map((d, i) => {
  const ordered = orderStops(d.stops, d.dest);
  const from = nameOf(ordered[0]), to = nameOf(ordered[ordered.length - 1]);
  console.log(`方向 ${i}（code=${d.code}）：${ordered.length} 站  ${from} → ${to}`);
  return { id: d.id, code: d.code != null ? String(d.code) : String(i), dest: d.dest, stops: ordered };
});

// 保留原记录里站数最多的那条作为宿主，其余删除
const hostId = keep[0] ? keep[0].fromLineId : ktIds[0];
const host = idx.lines[hostId];
// 备份
const bak = indexPath + '.bak-kt-' + new Date().toISOString().replace(/[:.]/g, '-');
fs.copyFileSync(indexPath, bak);

idx.lines[hostId] = {
  nr: 'KT',
  ta: 'OO',
  svc: host.svc || 'NORMAAL',
  m: 'tram',
  dirs: finalDirs,
};
for (const id of ktIds) if (id !== hostId) delete idx.lines[id];

fs.writeFileSync(indexPath, JSON.stringify(idx));
console.log(`\n已合并 ${ktIds.length} 条 KT 记录 → 保留 lineId=${hostId}（${finalDirs.length} 个方向），删除：${ktIds.filter((x) => x !== hostId).join(', ') || '无'}`);
console.log('备份：', path.basename(bak));
