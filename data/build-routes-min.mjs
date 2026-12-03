#!/usr/bin/env node
/**
 * build-routes-min.mjs — 从 De Lijn 官方 GTFS 生成页面内联用的精简线路几何
 *
 * 产物：data/routes-min.json（键 = "线路号|区域"，值 = 按方向排列，每个方向含全部变体 paths[]）
 *
 * 用法：
 *   node build-routes-min.mjs                 # 缓存存在则复用，否则下载
 *   node build-routes-min.mjs --refresh       # 强制重新下载 GTFS（换 feed 版本时用）
 *   node build-routes-min.mjs --tol=30 --dec=5
 *   node build-routes-min.mjs --cache=D:/tmp/gtfs-cache
 *
 * 依赖：仅 Node 18+ 内置模块（fetch/zlib/readline）。数据源：
 *   https://data.gtfs.be/delijn/gtfs/be-delijn-gtfs.zip（De Lijn 官方 GTFS Static）
 *
 * 流程：Range 分块并行下载 zip → 解压 5 个成员 → index.json 每条 dir 取同 route+dir
 *       的全部 shape，按端点/长度/采样聚类成“变体” → 依 shape_pt_sequence 排序 →
 *       首末站校正方向 → Douglas-Peucker（米制）+ 6 m 抽稀 → 写 JSON（每方向保留全部变体）
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const DATA = path.dirname(fileURLToPath(import.meta.url));
const ZIP_URL = 'https://data.gtfs.be/delijn/gtfs/be-delijn-gtfs.zip';
const MEMBERS = ['routes.txt', 'trips.txt', 'stops.txt', 'feed_info.txt', 'shapes.txt'];
const RAD = Math.PI / 180, Rm = 6371000;
const dist = (la1, lo1, la2, lo2) => Math.hypot(
  (lo1 - lo2) * RAD * Math.cos(((la1 + la2) / 2) * RAD) * Rm,
  (la1 - la2) * RAD * Rm);

const args = Object.fromEntries(process.argv.slice(2).map(a => {
  const m = a.match(/^--(\w+)(?:=(.*))?$/);
  return m ? [m[1], m[2] ?? true] : [a, true];
}));
const CACHE = args.cache || path.join(DATA, '.gtfs-cache');
const TOL = +(args.tol || 30);
const DEC = +(args.dec || 5);
const MIN_GAP = 6; // DP 之后的最小点距（米）

// ---------------------------------------------------------------- download
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function range(start, end, tries = 4) {
  for (let t = 0; t < tries; t++) {
    try {
      const r = await fetch(ZIP_URL, { headers: { Range: `bytes=${start}-${end}` } });
      if (r.status !== 206) throw new Error('HTTP ' + r.status);
      const b = Buffer.from(await r.arrayBuffer());
      if (b.length !== end - start + 1) throw new Error('short read ' + b.length);
      return b;
    } catch (e) {
      if (t === tries - 1) throw e;
      await sleep(2000 + 3000 * t);
    }
  }
}
async function download() {
  fs.mkdirSync(CACHE, { recursive: true });
  const size = +(await fetch(ZIP_URL, { method: 'HEAD' }).then(r => r.headers.get('content-length')));
  console.log('zip size', size);
  const tail = await range(size - 65536, size - 1);
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const cdSize = tail.readUInt32LE(eocd + 12), cdOff = tail.readUInt32LE(eocd + 16);
  const cd = await range(cdOff, cdOff + cdSize - 1);
  const entries = {};
  let p = 0;
  while (p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50) {
    const method = cd.readUInt16LE(p + 10);
    const compSize = cd.readUInt32LE(p + 20);
    const nameLen = cd.readUInt16LE(p + 28), extraLen = cd.readUInt16LE(p + 30), cmtLen = cd.readUInt16LE(p + 32);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    if (MEMBERS.includes(name)) entries[name] = { method, compSize, localOff: cd.readUInt32LE(p + 42) };
    p += 46 + nameLen + extraLen + cmtLen;
  }
  for (const name of MEMBERS) {
    const e = entries[name];
    if (!e) throw new Error('missing member ' + name);
    const out = path.join(CACHE, 'gtfs-' + name);
    if (fs.existsSync(out)) { console.log('cached', name); continue; }
    const lh = await range(e.localOff, e.localOff + 29);
    const dataStart = e.localOff + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    const CH = 1024 * 1024, n = Math.ceil(e.compSize / CH);
    const parts = new Array(n);
    let next = 0, done = 0;
    const worker = async () => {
      while (next < n) {
        const i = next++;
        const off = i * CH;
        parts[i] = await range(dataStart + off, Math.min(dataStart + off + CH, dataStart + e.compSize) - 1);
        process.stdout.write(`\r${name} ${++done}/${n} `);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker(), worker(), worker(), worker(), worker()]);
    const comp = Buffer.concat(parts);
    const raw = e.method === 8 ? zlib.inflateRawSync(comp) : comp;
    fs.writeFileSync(out, raw);
    console.log(`\n${name} -> ${raw.length} bytes`);
  }
}
async function ensureCache() {
  const missing = MEMBERS.filter(m => !fs.existsSync(path.join(CACHE, 'gtfs-' + m)));
  if (args.refresh || missing.length) {
    if (!args.refresh) console.log('cache missing:', missing.join(','));
    await download();
  }
}

// ---------------------------------------------------------------- csv
function readCsv(file) {
  const rows = fs.readFileSync(path.join(CACHE, 'gtfs-' + file), 'utf8').split('\n')
    .map(l => l.replace(/\r$/, '')).filter(l => l.trim());
  const h = rows[0].split(',');
  return { h, rows: rows.slice(1).map(l => l.split(',')) };
}
const col = (h, k) => {
  const i = h.indexOf(k);
  if (i < 0) throw new Error('missing column ' + k);
  return i;
};

// ---------------------------------------------------------------- main
await ensureCache();

const idx = JSON.parse(fs.readFileSync(path.join(DATA, 'index.json'), 'utf8'));
const feed = readCsv('feed_info.txt');
const feedVersion = feed.rows[0][col(feed.h, 'feed_version')];

const R = readCsv('routes.txt');
const [rId, rShort, rType] = ['route_id', 'route_short_name', 'route_type'].map(k => col(R.h, k));
const routeById = new Map(R.rows.map(c => [c[rId], { short: c[rShort], type: +c[rType] }]));
const byShort = new Map();
for (const [id, r] of routeById) {
  const k = r.short.trim().toLowerCase();
  if (!byShort.has(k)) byShort.set(k, []);
  byShort.get(k).push(id);
}

const S = readCsv('stops.txt');
const [sCode, sLat, sLon, sName] = ['stop_code', 'stop_lat', 'stop_lon', 'stop_name'].map(k => col(S.h, k));
const gtfsStop = new Map(S.rows.filter(c => c[sCode]).map(c => [c[sCode], { lat: +c[sLat], lon: +c[sLon], n: c[sName] }]));
const stopInfo = id => {
  const g = gtfsStop.get(id);
  if (g && Number.isFinite(g.lat)) return g;
  const s = idx.stops[id];
  return s && Number.isFinite(s.lat) ? { lat: s.lat, lon: s.lon, n: s.n } : null;
};

const T = readCsv('trips.txt');
const [tR, tS, tD] = ['route_id', 'shape_id', 'direction_id'].map(k => col(T.h, k));
const routeDirShapes = new Map();  // route|dir -> Set(shape)
const shapeTrips = new Map();      // shape -> trip 次数
for (const c of T.rows) {
  const k = c[tR] + '|' + c[tD];
  if (!routeDirShapes.has(k)) routeDirShapes.set(k, new Set());
  routeDirShapes.get(k).add(c[tS]);
  shapeTrips.set(c[tS], (shapeTrips.get(c[tS]) || 0) + 1);
}

// ---- 1) 每条 index dir 的候选 shape
const jobs = [];
let candCount = 0;
for (const [key, line] of Object.entries(idx.lines)) {
  for (const d of line.dirs) {
    const rid = 'gr:delijn:' + d.id;
    let cands = [...(routeDirShapes.get(rid + '|' + d.code) || [])];
    if (!cands.length) {
      const alts = (byShort.get(line.nr.trim().toLowerCase()) || []).filter(r => r !== rid);
      cands = alts.flatMap(r => [...(routeDirShapes.get(r + '|' + d.code) || [])]);
    }
    candCount += cands.length;
    jobs.push({ key, nr: line.nr, ta: line.ta, code: d.code, dest: d.dest, id: d.id, stops: d.stops, cands });
  }
}
const need = new Set(jobs.flatMap(j => j.cands));

// ---- 2) 读 shapes（只留需要的），按 shape_pt_sequence 排序后存 [lat,lon,lat,lon...]
// shapes.txt 的行顺序不一定等于 sequence 顺序，必须排序，否则折线会跳点
const shapes = new Map();
{
  const rl = readline.createInterface({ input: fs.createReadStream(path.join(CACHE, 'gtfs-shapes.txt')), crlfDelay: Infinity });
  let h = null, iId, iLat, iLon, iSeq;
  for await (const line of rl) {
    const c = line.replace('\r', '').split(',');
    if (!h) {
      h = c;
      iId = col(h, 'shape_id'); iLat = col(h, 'shape_pt_lat');
      iLon = col(h, 'shape_pt_lon'); iSeq = col(h, 'shape_pt_sequence');
      continue;
    }
    const id = c[iId];
    if (!need.has(id)) continue;
    let a = shapes.get(id);
    if (!a) shapes.set(id, a = []); // [seq,lat,lon,...]
    a.push(+c[iSeq], +c[iLat], +c[iLon]);
  }
}
console.log('candidate shapes', need.size, 'loaded', shapes.size);
for (const [id, a] of shapes) {
  const n = a.length / 3;
  const perm = new Array(n);
  for (let i = 0; i < n; i++) perm[i] = i;
  perm.sort((x, y) => a[x * 3] - a[y * 3]);
  const out = new Array(n * 2);
  for (let i = 0; i < n; i++) { out[i * 2] = a[perm[i] * 3 + 1]; out[i * 2 + 1] = a[perm[i] * 3 + 2]; }
  shapes.set(id, out);
}

// ---- 3) 匹配：站点覆盖率优先，其次中位距离，最后 trip 频次
const CELL = 0.01;
const gridOf = flat => {
  const g = new Map();
  for (let i = 0; i < flat.length; i += 2) {
    const k = Math.floor(flat[i + 1] / CELL) + ':' + Math.floor(flat[i] / CELL);
    let a = g.get(k); if (!a) g.set(k, a = []);
    a.push(flat[i], flat[i + 1]);
  }
  return g;
};
const minDist = (g, la, lo) => {
  const cx = Math.floor(lo / CELL), cy = Math.floor(la / CELL);
  let best = Infinity;
  for (let r = 0; r <= 6; r++) {
    for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
      if (r && Math.max(Math.abs(i), Math.abs(j)) !== r) continue;
      const a = g.get((cx + i) + ':' + (cy + j));
      if (!a) continue;
      for (let p = 0; p < a.length; p += 2) {
        const q = dist(la, lo, a[p], a[p + 1]);
        if (q < best) best = q;
      }
    }
    if (best < r * CELL * 111000) break;
  }
  return best;
};
const median = a => { const s = a.toSorted((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

const norm = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// ---- 3) 变体选择：每个方向保留全部变体几何（同几何 shape 先聚类去重）
// 旧版只留“覆盖率最高的一条”，分支段（如 T4 的 UZ 段）因此丢失。
const COVER_M = 300;       // 站点算“落在该变体上”的阈值
const MIN_TRIPS_RATIO = 0.2; // 除新增覆盖外，仅保留 trip 占比 ≥20% 的主变体
const SIG_K = 12;

const sigOf = (() => {
  const cache = new Map();
  return (sid) => {
    if (cache.has(sid)) return cache.get(sid);
    const f = shapes.get(sid);
    const n = f.length / 2;
    let len = 0;
    for (let i = 2; i < f.length; i += 2) len += dist(f[i - 2], f[i - 1], f[i], f[i + 1]);
    const samples = [];
    for (let k = 0; k < SIG_K; k++) {
      const idx = Math.round(k * (n - 1) / (SIG_K - 1));
      samples.push(f[idx * 2], f[idx * 2 + 1]);
    }
    const sig = { s: [f[0], f[1]], e: [f[f.length - 2], f[f.length - 1]], len, samples };
    cache.set(sid, sig);
    return sig;
  };
})();
const rmsOf = (a, b, rev) => {
  let sum = 0;
  for (let k = 0; k < SIG_K; k++) {
    const j = rev ? SIG_K - 1 - k : k;
    const d = dist(a.samples[k * 2], a.samples[k * 2 + 1], b.samples[j * 2], b.samples[j * 2 + 1]);
    sum += d * d;
  }
  return Math.sqrt(sum / SIG_K);
};
// 同一变体判定：端点 ≤40 m（同向或反向）、长度差 ≤20%、12 点采样 RMS ≤35 m
const sameVariant = (a, b) => {
  if (Math.abs(a.len - b.len) / Math.max(a.len, b.len, 1) > 0.2) return false;
  const same = dist(a.s[0], a.s[1], b.s[0], b.s[1]) <= 40 && dist(a.e[0], a.e[1], b.e[0], b.e[1]) <= 40;
  const rev = dist(a.s[0], a.s[1], b.e[0], b.e[1]) <= 40 && dist(a.e[0], a.e[1], b.s[0], b.s[1]) <= 40;
  if (!same && !rev) return false;
  return Math.min(rmsOf(a, b, false), rmsOf(a, b, true)) <= 35;
};
const coverOf = (flat, st) => {
  const g = gridOf(flat);
  const covered = new Set();
  st.forEach((s, i) => { if (minDist(g, s.lat, s.lon) <= COVER_M) covered.add(i); });
  return covered;
};

const chosen = [];
let noStopList = 0, reversedCnt = 0, multiPathDirs = 0, clustersTotal = 0;
for (const j of jobs) {
  const st = j.stops.map(stopInfo).filter(Boolean);
  const cands = j.cands.filter(s => { const f = shapes.get(s); return f && f.length >= 4; });
  if (!cands.length) continue;
  // 按 trip 频次降序做贪心聚类，同几何的 shape 合并为一个变体
  cands.sort((a, b) => (shapeTrips.get(b) || 0) - (shapeTrips.get(a) || 0));
  const clusters = [];
  for (const sid of cands) {
    const sig = sigOf(sid);
    const cl = clusters.find(c => sameVariant(sig, c.sig));
    if (cl) cl.trips += shapeTrips.get(sid) || 0;
    else clusters.push({ sid, sig, trips: shapeTrips.get(sid) || 0 });
  }
  clustersTotal += clusters.length;
  for (const cl of clusters) {
    cl.flat = shapes.get(cl.sid);
    if (st.length) {
      cl.covered = coverOf(cl.flat, st);
      cl.cov = cl.covered.size / st.length;
    } else { cl.covered = new Set(); cl.cov = 0; }
  }
  const maxTrips = Math.max(...clusters.map(c => c.trips), 1);
  clusters.sort((a, b) => b.cov - a.cov || b.trips - a.trips);
  // 保留：能新增站点覆盖的变体，或 trip 占比 ≥20% 的主变体；无站点列表时取高频前几条
  const keep = [], covered = new Set();
  for (const cl of clusters) {
    if (!st.length) {
      if (cl.trips >= maxTrips * 0.1 || keep.length < 2) keep.push(cl);
    } else if ([...cl.covered].some(i => !covered.has(i)) || cl.trips >= maxTrips * MIN_TRIPS_RATIO) {
      keep.push(cl);
    }
    for (const i of cl.covered) covered.add(i);
  }
  if (!keep.length) keep.push(clusters[0]);
  for (const cl of keep) chosen.push({ ...j, sid: cl.sid, flat: cl.flat, trips: cl.trips, cov: st.length ? cl.cov : null });
  if (!st.length) noStopList++;
  if (keep.length > 1) multiPathDirs++;
}
console.log('variants', clustersTotal, 'chosen paths', chosen.length, 'multi-path dirs', multiPathDirs);

// 注：不再做半线拼接。每个变体各自成 path，页面绘制该方向全部 path，
// Kusttram 这类被 GTFS 拆成两段的线路自然拼接显示（接缝 0 m），不必合成单条折线。

// ---- 4) 方向校正：终点站（index dest 站名）应落在折线末端
//      只有“一端确实贴着终点站、另一端明显更远”时才反转；两端都远说明站名匹配不可靠，保持 GTFS 原方向
const revLog = [];
let orientChecked = 0, orientSkipped = 0;
for (const c of chosen) {
  const src = c.flat;
  if (!src || src.length < 4) continue;
  let flat = src;
  const dnorm = norm(c.dest);
  const toks = dnorm.split(' ').filter(t => t.length > 2);
  if (toks.length) {
    let dst = null, bestHits = 0;
    for (const id of c.stops) {
      const s = stopInfo(id);
      if (!s || !s.n) continue;
      const sn = norm(s.n);
      const hits = toks.filter(t => sn.includes(t)).length;
      if (hits > bestHits) { bestHits = hits; dst = s; }
    }
    if (dst && bestHits >= Math.max(2, Math.ceil(toks.length / 2))) {
      const dFirst = dist(flat[0], flat[1], dst.lat, dst.lon);
      const dLast = dist(flat[flat.length - 2], flat[flat.length - 1], dst.lat, dst.lon);
      if (Math.min(dFirst, dLast) >= 1000) {
        orientSkipped++;
      } else {
        orientChecked++;
        if (dFirst + 200 < dLast) {
          const n = src.length, tmp = new Array(n);
          for (let i = 0; i < n / 2; i += 2) {
            tmp[i] = src[n - 2 - i]; tmp[i + 1] = src[n - 1 - i];
          }
          flat = tmp;
          reversedCnt++;
          revLog.push(`${c.nr}|${c.ta} d${c.code} ${Math.round(dFirst)}/${Math.round(dLast)}m`);
        }
      }
    }
  }
  c.flat = flat;
}
if (args.dump) {
  fs.writeFileSync(args.dump, JSON.stringify(chosen.map(c => ({
    key: c.key, id: c.id, nr: c.nr, ta: c.ta, code: c.code, dest: c.dest,
    sid: c.sid, trips: c.trips, cov: c.cov, pts: c.flat ? c.flat.length / 2 : 0,
  }))));
}

// ---- 5) Douglas-Peucker（米制）+ 6 m 抽稀，返回保留点在源折线中的下标
// 保留点用源点下标表示，拼接回填时不会错位
function pickIndices(flat, tol) {
  const n = flat.length / 2;
  if (n < 2) return [0];
  const lat0 = flat[0] * RAD;
  const kx = Math.cos(lat0) * RAD * Rm, ky = RAD * Rm;
  const X = i => flat[i * 2 + 1] * kx, Y = i => flat[i * 2] * ky;
  const keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    if (b - a < 2) continue;
    const ax = X(a), ay = Y(a), dx = X(b) - ax, dy = Y(b) - ay;
    const l2 = dx * dx + dy * dy;
    let max = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      let d;
      if (l2 === 0) d = Math.hypot(X(i) - ax, Y(i) - ay);
      else {
        const t = Math.max(0, Math.min(1, ((X(i) - ax) * dx + (Y(i) - ay) * dy) / l2));
        d = Math.hypot(X(i) - ax - t * dx, Y(i) - ay - t * dy);
      }
      if (d > max) { max = d; idx = i; }
    }
    if (max > tol) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  const ids = [];
  for (let i = 0; i < n; i++) if (keep[i]) ids.push(i);
  if (ids.length <= 2) return ids;
  const th = [ids[0]];
  for (let k = 1; k < ids.length - 1; k++) {
    const a = th[th.length - 1], b = ids[k];
    if (dist(flat[a * 2], flat[a * 2 + 1], flat[b * 2], flat[b * 2 + 1]) >= MIN_GAP) th.push(b);
  }
  th.push(ids[ids.length - 1]);
  return th;
}
// 拼接线路：DP 后仍可能出现长直线弦，把源点按 ≤maxGap 回填，保证接缝附近没有大跳点
function densifyIdx(flat, ids, maxGap) {
  const res = [ids[0]];
  for (let k = 0; k < ids.length - 1; k++) {
    let last = ids[k];
    for (let i = ids[k] + 1; i < ids[k + 1]; i++) {
      if (dist(flat[last * 2], flat[last * 2 + 1], flat[i * 2], flat[i * 2 + 1]) >= maxGap) { res.push(i); last = i; }
    }
    res.push(ids[k + 1]);
  }
  return res;
}

// ---- 6) 输出结构（键 = 线路号|区域；每个方向带 paths[]，含该方向全部变体几何）
const round = v => Math.round(v * 10 ** DEC) / 10 ** DEC;
let ptsIn = 0, ptsOut = 0, droppedDegenerate = 0, dupPaths = 0, maxDev = 0, maxGap = 0;
const dirMap = new Map(); // 同 key/方向/终点 合并
const pathSig = P => {
  const n = P.length, samples = [];
  for (let k = 0; k < SIG_K; k++) {
    const i = Math.round(k * (n - 1) / (SIG_K - 1));
    samples.push(P[i][0], P[i][1]);
  }
  let len = 0;
  for (let i = 1; i < n; i++) len += dist(P[i - 1][0], P[i - 1][1], P[i][0], P[i][1]);
  return { s: [P[0][0], P[0][1]], e: [P[n - 1][0], P[n - 1][1]], len, samples };
};
// 简化后的折线去重：同向、端点 ≤40 m、长度差 ≤15%、12 点 RMS ≤25 m
const samePath = (a, b) => {
  if (!b) return false;
  if (Math.abs(a.len - b.len) / Math.max(a.len, b.len, 1) > 0.15) return false;
  if (dist(a.s[0], a.s[1], b.s[0], b.s[1]) > 40 || dist(a.e[0], a.e[1], b.e[0], b.e[1]) > 40) return false;
  return rmsOf(a, b, false) <= 25;
};
for (const c of chosen) {
  const key = `${c.nr}|${c.ta}`;
  const flat = c.flat;
  if (!flat || flat.length < 4) { droppedDegenerate++; continue; }
  const ids = pickIndices(flat, TOL);
  if (ids.length < 2) { droppedDegenerate++; continue; }
  const P = ids.map(i => [flat[i * 2], flat[i * 2 + 1]]);
  const nOut = P.length;
  // 校验：原始点到简化折线的最大偏差
  const lat0 = flat[0] * RAD, kx = Math.cos(lat0) * RAD * Rm, ky = RAD * Rm;
  const segD = (la, lo, a, b) => {
    const px = lo * kx, py = la * ky, ax = a[1] * kx, ay = a[0] * ky, bx = b[1] * kx, by = b[0] * ky;
    const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
    const t = l2 ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / l2)) : 0;
    return Math.hypot(px - ax - t * dx, py - ay - t * dy);
  };
  let dev = 0;
  for (let i = 0; i < flat.length; i += 2) {
    let d = Infinity;
    for (let k = 1; k < P.length; k++) d = Math.min(d, segD(flat[i], flat[i + 1], P[k - 1], P[k]));
    if (d > dev) dev = d;
  }
  maxDev = Math.max(maxDev, Number.isFinite(dev) ? dev : 0);
  for (let k = 1; k < P.length; k++) maxGap = Math.max(maxGap, dist(P[k - 1][0], P[k - 1][1], P[k][0], P[k][1]));

  ptsIn += flat.length / 2;
  const arr = P.map(([la, lo]) => [round(la), round(lo)]);
  const sig = pathSig(P);
  const dedupe = key + '*' + c.code + '*' + c.dest;
  let g = dirMap.get(dedupe);
  if (!g) dirMap.set(dedupe, g = { key, d: c.code, to: c.dest, id: c.id, paths: [] });
  const dup = g.paths.find(pp => samePath(sig, pp.sig));
  if (dup) {
    dupPaths++;
    if (c.trips > dup.t) { dup.t = c.trips; dup.v = c.sid; dup.p = arr; dup.n = nOut; dup.sig = sig; }
    continue;
  }
  const path = { v: c.sid, t: c.trips, n: nOut, p: arr };
  Object.defineProperty(path, 'sig', { value: sig, enumerable: false, writable: true, configurable: true });
  g.paths.push(path);
  ptsOut += nOut;
}
const lines = {};
for (const dedupe of [...dirMap.keys()].sort()) {
  const g = dirMap.get(dedupe);
  g.paths.sort((a, b) => b.t - a.t || b.n - a.n);
  (lines[g.key] ||= []).push({ d: g.d, to: g.to, id: g.id, paths: g.paths });
}
for (const v of Object.values(lines)) v.sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : a.to.localeCompare(b.to)));

const dirs = Object.values(lines).reduce((a, v) => a + v.length, 0);
const pathsCount = Object.values(lines).reduce((a, v) => a + v.reduce((x, d) => x + d.paths.length, 0), 0);
// 跨区域重号：同一线路号出现在多个区域（靠站点最近距离匹配来消歧，而不是只看线路号）
const nrByRegion = new Map();
for (const line of Object.values(idx.lines)) {
  if (!nrByRegion.has(line.nr)) nrByRegion.set(line.nr, new Set());
  nrByRegion.get(line.nr).add(line.ta);
}
const crossRegion = Object.values(idx.lines).filter(l => nrByRegion.get(l.nr).size > 1).length;
const meta = {
  src: 'De Lijn GTFS shapes (data.gtfs.be/delijn/gtfs/be-delijn-gtfs.zip)',
  feed: feedVersion,
  built: new Date().toISOString().slice(0, 10),
  key: 'nr|ta —— nr=线路号, ta=index 区域码（AN/GE/KE/LI/...）',
  fields: {
    d: '方向码（index dir.code；同键内 0/1 按升序排列）',
    to: '终点站名（index dir.dest，等于 GTFS trip_headsign）',
    id: 'index 方向记录 id（index dirs[].id，5 位，可据此回溯 index.json 原始记录）',
    paths: '该方向的全部变体折线数组，按 t 降序；页面应绘制该方向所有 path（不要只取第一条）',
    'paths[].v': '变体标识（GTFS shape_id，可用于回溯 feed 中的 shape）',
    'paths[].t': '该变体在 feed 中的 trip 数（越大越主流）',
    'paths[].n': '该变体折线点数',
    'paths[].p': '折线 [[lat,lng],...]，已按行车方向排列',
  },
  tol: TOL, minGapM: MIN_GAP, dec: DEC, coverM: COVER_M,
  lines: Object.keys(lines).length, dirs, paths: pathsCount, ptsSrc: ptsIn, pts: ptsOut, bytes: 0,
  filters: {
    degeneratePts: 'shapes 点数 <2 或简化后 <2 的变体直接丢弃',
    variants: '同几何 shape 先按端点/长度/12 点采样聚类；保留能新增站点覆盖的变体，或 trip 占比 ≥20% 的主变体',
    duplicatePaths: '简化后同向、端点 ≤40 m、长度差 ≤15%、采样 RMS ≤25 m 的 path 只留一条',
    notInIndex: '只遍历 index.json 的 361 条记录，旧编号不在其中就不会出现',
  },
  noStopList, reversed: reversedCnt, orientChecked, orientSkipped, droppedDegenerate, dupPaths,
  indexLines: Object.keys(idx.lines).length, crossRegionLines: crossRegion,
  mergedSameNrArea: Object.keys(idx.lines).length - Object.keys(lines).length,
  maxDeviationM: Math.round(maxDev), maxGapM: Math.round(maxGap),
};
let json = '';
for (let i = 0; i < 3; i++) { // meta.bytes 记录自身长度，迭代到稳定
  json = JSON.stringify({ meta, lines });
  const n = Buffer.byteLength(json);
  if (meta.bytes === n) break;
  meta.bytes = n;
}
const outPath = path.join(DATA, 'routes-min.json');
if (!args.dry) fs.writeFileSync(outPath, json);

const mb = s => (s / 1048576).toFixed(2) + ' MB';
console.log(`\n${'='.repeat(56)}`);
console.log(`tolerance ${TOL} m, ${DEC} 位小数`);
console.log(`points   ${ptsIn} -> ${ptsOut} (${(100 * ptsOut / ptsIn).toFixed(1)}%)`);
console.log(`size     ${meta.bytes} bytes = ${mb(meta.bytes)}  (raw, uncompressed)`);
console.log(`coverage ${Object.keys(lines).length} keys / ${dirs} dirs / ${pathsCount} paths  (index 361 lines)`);
console.log(`quality  max deviation ${meta.maxDeviationM} m, max gap ${meta.maxGapM} m`);
console.log(`filters  degenerate ${droppedDegenerate}, no-stop-list ${noStopList}, reversed ${reversedCnt}, dup paths ${dupPaths}`);
if (revLog.length) console.log('  reversed sample:', revLog.slice(0, 5).join(' | '));
console.log(`-> ${outPath}`);
