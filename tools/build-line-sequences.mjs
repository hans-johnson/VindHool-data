#!/usr/bin/env node
/**
 * 从官方 GTFS 静态包的 stop_times.txt 反推 TEC / STIB / SNCB 的「线路 → 方向 → 站序」。
 *
 * 背景：data/sources.json 里这三家的 lines[id][2] 是空数组（打包时只取了 routes/trips/shapes，
 * 没有读 stop_times），所以线路详情页只有折线、没有站序。其实官方 GTFS 静态包里
 * stop_times.txt 是齐的 —— 不需要任何第三方数据源，也不需要用轨迹去「猜」经过哪些站。
 *
 * 数据源（2026-11-09 实测可访问）：
 *   https://data.gtfs.be/tec/gtfs/be-tec-gtfs.zip    ~79 MB
 *   https://data.gtfs.be/stib/gtfs/be-stib-gtfs.zip  ~19 MB
 *   https://data.gtfs.be/sncb/gtfs/be-sncb-gtfs.zip  ~27 MB
 * 每个 zip 都含 agency/routes/trips/stops/stop_times/shapes（SNCB 没有 shapes）。
 * 本地临时目录：C:/Users/PHANT/Documents/Trae-CN/temp_20261105_02/gtfs/{full/<id>.zip,<id>/}
 *
 * 算法：
 *   ① trips.txt → trip_id ⇒ {routeId, dirId, headsign}
 *   ② 顺序流式读 stop_times.txt（按 trip_id 分组，行内按 stop_sequence 排序）
 *   ③ 每个 (routeId, dirId, headsign) 组合统计「站序签名」出现次数，取最高频；
 *      次数相同取站更多的那条（避免短程区间车变成主线站序）
 *   ④ 每个 route 最多留 2 个方向，站 id 归一到 sources.json 的命名空间并过滤未知 id
 *   ⑤ 新包的 route_id 必须过 routeIdAlias() 桥接回 sources.json 的旧 id
 *      （STIB 新旧包编号含义不同、SNCB 带 gr:nmbssncb: 前缀；数字后缀绝不能直接套）
 *   ⑥ 输出 data/line-sequences.json；tools/build-web.js 会把它合进 window.SOURCES
 *
 * ⚠️ 所有文件必须取自同一个 zip：旧解压目录里的 SNCB trips.txt 是 gs:/gr: 命名空间，
 *    与新包 stop_times.txt 对不上，混读会得到「有效行程 0」（见 gtfs-common.mjs）。
 *
 * 用法：
 *   node tools/build-line-sequences.mjs                 # 处理全部可用来源
 *   node tools/build-line-sequences.mjs --src=stib     # 只处理一个
 *   node tools/build-line-sequences.mjs --dry          # 只统计不写文件
 */
import fs from 'fs';
import path from 'path';
import { ROOT, csvCells, idx, normStopId, sourceFiles, routeIdAlias } from './gtfs-common.mjs';

const OUT = path.join(ROOT, 'data', 'line-sequences.json');
const argv = process.argv.slice(2);
const only = (argv.find((a) => a.startsWith('--src=')) || '').slice(6);
const dry = argv.includes('--dry');
const SOURCES = only ? [only] : ['tec', 'stib', 'sncb'];

async function buildOne(src, knownStops) {
  const files = sourceFiles(src);
  const alias = await routeIdAlias(files, src);
  const tripMap = new Map();
  let header = null;
  for await (const line of files.get('trips.txt')) {
    if (!header) { header = csvCells(line); continue; }
    if (!line.trim()) continue;
    const c = csvCells(line), g = idx(c, header);
    const tid = g('trip_id');
    if (!tid) continue;
    tripMap.set(tid, {
      routeId: g('route_id'),
      dirId: g('direction_id'),
      /* 只认 trip_headsign。TEC 没有这一列，但有个 trip_short_name 是「班次运行号」
         （16 / 20 这类数字），拿它当终点名会显示成数字；没有 headsign 时由 flush()
         改用该方向末站的真实站名。 */
      headsign: g('trip_headsign') || '',
    });
  }
  if (!tripMap.size) throw new Error(`${src}: trips.txt 为空`);

  /* 签名统计：key = routeId|dirId|headsign|站序哈希；值只存一份站序数组 */
  const sig = new Map();
  let curTrip = '', curStops = [], rows = 0, used = 0;
  header = null;
  const flush = () => {
    if (!curTrip || !curStops.length) { curStops = []; return; }
    const t = tripMap.get(curTrip);
    if (t && knownStops) {
      curStops.sort((a, b) => a[0] - b[0]);
      const ids = curStops.map((x) => x[1]).filter((id) => knownStops.has(id));
      if (ids.length >= 2) {
        const key = [t.routeId, t.dirId, t.headsign, ids.join(',')].join('|');
        const cur = sig.get(key);
        if (cur) cur.count += 1;
        else sig.set(key, { count: 1, routeId: t.routeId, dirId: t.dirId, headsign: t.headsign, ids });
        used += 1;
      }
    }
    curStops = [];
  };
  for await (const line of files.get('stop_times.txt')) {
    if (!header) { header = csvCells(line); continue; }
    if (!line.trim()) continue;
    const c = csvCells(line), g = idx(c, header);
    const tid = g('trip_id');
    if (!tid) continue;
    rows += 1;
    if (tid !== curTrip) { flush(); curTrip = tid; }
    if (tripMap.has(tid)) curStops.push([Number(g('stop_sequence')) || 0, normStopId(g('stop_id'))]);
  }
  flush();

  /* 按 route 汇总方向：dirId 相同取最高频签名；没有 direction_id 时按 headsign 分 */
  const byRoute = new Map();
  for (const s of sig.values()) {
    let r = byRoute.get(s.routeId);
    if (!r) byRoute.set(s.routeId, r = new Map());
    const dk = s.dirId || ('H:' + s.headsign);
    const old = r.get(dk);
    if (!old || s.count > old.count || (s.count === old.count && s.ids.length > old.ids.length)) r.set(dk, s);
  }
  const out = {};
  for (const [routeId, dirMap] of byRoute) {
    /* 新包 route_id 必须换成 sources.json 的旧键；映射不上就丢弃，
       否则会把别的线路的站序挂到同号线路上（比没有站序更糟）。 */
    const outIds = alias ? (alias.has(routeId) ? [alias.get(routeId)] : []) : [routeId];
    if (!outIds.length) continue;
    const dirs = [...dirMap.values()]
      .sort((a, b) => (String(a.dirId).localeCompare(String(b.dirId))) || (b.count - a.count))
      .slice(0, 2);
    if (!dirs.length) continue;
    const packed = dirs.map((d) => {
      const dest = String(d.headsign || knownStops.get(d.ids[d.ids.length - 1])?.[0] || '').trim();
      return [dest, d.ids.slice(0, 200), String(d.dirId || '')];
    });
    for (const id of outIds) out[id] = packed;
  }
  console.log(`${src}: trips ${tripMap.size} · stop_times 行 ${rows} · 有效行程 ${used} · 签名 ${sig.size} · 有站序线路 ${Object.keys(out).length}`);
  return out;
}

const sources = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'sources.json'), 'utf8'));
const result = {};
for (const src of SOURCES) {
  if (!sources[src]) { console.log(`skip ${src}（sources.json 里没有）`); continue; }
  const known = new Map(Object.entries(sources[src].stops || {}));
  try { result[src] = await buildOne(src, known); }
  catch (e) { console.log(`${src}: 跳过 —— ${e.message}`); }
}
if (!dry) {
  fs.writeFileSync(OUT, JSON.stringify(result));
  console.log(`写出 ${OUT} (${fs.statSync(OUT).size} bytes)`);
  for (const [k, v] of Object.entries(result)) {
    const sample = Object.entries(v)[0];
    if (sample) console.log(`  ${k} 样例 ${sample[0]} → ${JSON.stringify(sample[1]).slice(0, 220)}`);
  }
} else {
  console.log('(--dry 未写文件)');
}
