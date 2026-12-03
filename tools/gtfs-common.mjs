#!/usr/bin/env node
/**
 * 三家官方 GTFS 静态包的共用读取层（给 build-line-sequences.mjs / build-gtfs-shapes.mjs 用）。
 *
 * 官方包：C:/Users/PHANT/Documents/Trae-CN/temp_20261105_02/gtfs/full/<src>.zip
 *   https://data.gtfs.be/tec/gtfs/be-tec-gtfs.zip
 *   https://data.gtfs.be/stib/gtfs/be-stib-gtfs.zip
 *   https://data.gtfs.be/sncb/gtfs/be-sncb-gtfs.zip
 *
 * ⚠️ 两条铁律：
 *   ① 同一个脚本里所有 txt 必须取自同一个 zip。旧解压目录（<TMP>/<src>/）里的
 *      SNCB trips.txt 是 gs:/gr: 命名空间，与新包 stop_times.txt 混读会得到「有效行程 0」。
 *   ② 新旧包的 route_id 不是一套编号（STIB 尤其明显：旧包 '1'=地铁5，新包 '1'=地铁6）。
 *      data/sources.json 用的是旧包 id，凡是从新包读出来的线路必须过 routeIdAlias()。
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn, spawnSync } from 'child_process';
import readline from 'readline';

export const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TMP = 'C:/Users/PHANT/Documents/Trae-CN/temp_20261105_02/gtfs';

/** 一行 CSV → 字段数组（处理引号内逗号与转义双引号） */
export function csvCells(line) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === '"') {
      if (q && line[i + 1] === '"') { cur += '"'; i += 1; }
      else q = !q;
    } else if (c === ',' && !q) { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}
export function idx(cells, header) {
  const m = Object.create(null);
  header.forEach((h, i) => { m[h] = i; });
  return (name) => (name in m ? cells[m[name]] : '');
}
/** stop_times.txt 的 stop_id 在 GTFS 里可能带 gs:<agency>: 前缀，sources.json 里已剥掉 */
export const normStopId = (s) => String(s || '').trim().replace(/^gs:[^:]+:/, '');
const normKey = (s) => String(s || '').replace(/\s+/g, ' ').trim().toUpperCase();

/** 优先完整 zip；返回 { get(file) → async line generator, dir, zip, names } */
export function sourceFiles(src) {
  const ok = (z) => {
    if (!fs.existsSync(z) || fs.statSync(z).size < 100000) return false;
    return spawnSync('unzip', ['-t', z], { stdio: 'ignore' }).status === 0;
  };
  const fullZip = path.join(TMP, 'full', `${src}.zip`);
  const oldZip = path.join(TMP, `${src}.zip`);
  const zip = ok(fullZip) ? fullZip : (ok(oldZip) ? oldZip : '');
  const dir = path.join(TMP, src);
  const names = new Set();
  if (zip) {
    const r = spawnSync('unzip', ['-Z1', zip], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (r.status === 0) for (const n of String(r.stdout || '').split(/\r?\n/)) if (n.trim()) names.add(n.trim());
  }
  const get = async function* (file) {
    if (names.has(file)) {
      const p = spawn('unzip', ['-p', zip, file], { stdio: ['ignore', 'pipe', 'ignore'] });
      const rl = readline.createInterface({ input: p.stdout, crlfDelay: Infinity });
      for await (const l of rl) yield l;
      return;
    }
    const plain = path.join(dir, file);
    if (fs.existsSync(plain)) {
      const rl = readline.createInterface({ input: fs.createReadStream(plain), crlfDelay: Infinity });
      for await (const l of rl) yield l;
      return;
    }
    throw new Error(`${src}: 找不到 ${file}（zip 与解压目录都没有）`);
  };
  return { get, dir, zip, names };
}

/**
 * 新包 route_id → data/sources.json 里的旧 route_id。
 * TEC 新旧 id 完全相同（无需映射）；STIB / SNCB 按 (short_name, long_name) 精确配对，
 * 只有唯一命中才建立映射，宁缺勿错 —— 数字后缀绝不能直接套。
 */
export async function routeIdAlias(files, src, sources) {
  if (src === 'tec') return null;                   // 新旧包 id 一致，实测 872/872
  const oldRoutes = path.join(files.dir, 'routes.txt');
  if (!fs.existsSync(oldRoutes)) { console.log(`${src}: 缺少旧 routes.txt，无法做线路 id 桥接`); return null; }
  const key = (sn, ln) => `${normKey(sn)}|${normKey(ln)}`;
  const lines = fs.readFileSync(oldRoutes, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const oldByKey = new Map();
  const oh = csvCells(lines[0]);
  for (let i = 1; i < lines.length; i += 1) {
    const g = idx(csvCells(lines[i]), oh);
    const k = key(g('route_short_name'), g('route_long_name'));
    if (!oldByKey.has(k)) oldByKey.set(k, []);
    oldByKey.get(k).push(g('route_id'));
  }
  const alias = new Map();
  let hdr = null, seen = 0, dup = 0, miss = 0;
  for await (const line of files.get('routes.txt')) {
    if (!hdr) { hdr = csvCells(line); continue; }
    if (!line.trim()) continue;
    const g = idx(csvCells(line), hdr);
    const rid = g('route_id');
    if (!rid) continue;
    /* ⚠️ 不能因为「新包 id 在 sources.json 里也存在」就直接当同一条线：
       STIB 新旧包都用 1..89 编号但含义不同（新包 '1'=地铁6，旧包 '1'=地铁5）。
       一律按 (short_name, long_name) 配对。 */
    const cand = oldByKey.get(key(g('route_short_name'), g('route_long_name'))) || [];
    seen += 1;
    if (cand.length === 1) alias.set(rid, cand[0]);
    else if (cand.length > 1) dup += 1;
    else miss += 1;
  }
  console.log(`${src}: route_id 桥接 ${alias.size}/${seen} 条（多义跳过 ${dup} · 未命中 ${miss}）`);
  return alias;
}
