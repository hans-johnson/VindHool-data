#!/usr/bin/env node
/**
 * merge-heatmap.mjs — 把三站采集到的「摄点」合并进 data/heatmap-locations.json
 *
 * 输入：采集目录里的 heatmap_locations.csv
 *       （由 ~/.workbuddy-ai/skills/transphoto-photo-heatmap/scripts/build_heatmap.py 产出）
 * 输出：更新 data/heatmap-locations.json（页面 window.HEAT_ROWS 用的就是这份）
 *
 * 合并口径（不删任何旧数据）：
 *   - 键：site + 网格号（新版 cells，服务端稳定）或 site + 6 位小数坐标（旧版 exact_coord）
 *     ⚠️ 不能用 location_id 做键：采集端每次按顺序重新编号（TP-00001 每批指向不同地点）
 *   - 命中 → count 取两者较大值（每次采集都是有界范围，新结果可能只覆盖部分视窗，
 *     直接覆盖会把历史累计值改小）；代表图按较大 count 的那一方保留
 *   - 未命中 → 追加；本次没抓到的记录原样保留
 *
 * 用法：
 *   node tools/merge-heatmap.mjs --in=<采集目录>            # 合并并写回
 *   node tools/merge-heatmap.mjs --in=<采集目录> --dry      # 只统计不写
 *   node tools/merge-heatmap.mjs --in=<采集目录> --replace  # 同 site 全量替换（慎用）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = path.join(ROOT, 'data', 'heatmap-locations.json');
const argv = process.argv.slice(2);
const argOf = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const DRY = argv.includes('--dry');
const REPLACE = argv.includes('--replace');
const SRC_DIR = path.resolve(argOf('in') || path.join(ROOT, 'data', 'photo-heat'));

/* 找 CSV：--csv=<文件> 最优先；否则 --in=<目录> 里 heatmap_locations.csv，
   再退到 heatmap_locations*.csv（外部成果包常叫 heatmap_locations_all.csv） */
function findCsv() {
  const direct = argOf('csv');
  if (direct) {
    const p = path.resolve(direct);
    if (fs.existsSync(p)) return p;
    console.error(`找不到 --csv 指定的文件：${p}`);
    process.exit(1);
  }
  const exact = path.join(SRC_DIR, 'heatmap_locations.csv');
  if (fs.existsSync(exact)) return exact;
  if (fs.existsSync(SRC_DIR)) {
    const cands = fs
      .readdirSync(SRC_DIR)
      .filter((f) => /^heatmap_locations.*\.csv$/i.test(f))
      .map((f) => path.join(SRC_DIR, f))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (cands.length) return cands[0];
  }
  console.error(`在 ${SRC_DIR} 里找不到 heatmap_locations*.csv\n用 --in=<目录> 或 --csv=<文件> 指定。`);
  process.exit(1);
}
const CSV = findCsv();

/* 极简 RFC4180 解析（字段可含逗号/引号/换行） */
function parseCSV(text) {
  const rows = [];
  let i = 0;
  const n = text.length;
  while (i < n) {
    const row = [];
    let field = '';
    while (i < n) {
      const c = text[i];
      if (c === '"') {
        i++;
        while (i < n) {
          if (text[i] === '"') {
            if (text[i + 1] === '"') { field += '"'; i += 2; } else { i++; break; }
          } else field += text[i++];
        }
      } else if (c === ',') { row.push(field); field = ''; i++; }
      else if (c === '\r' || c === '\n') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        i++;
        break;
      } else field += text[i++];
    }
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  return rows;
}

const rows = parseCSV(fs.readFileSync(CSV, 'utf8').replace(/^\uFEFF/, ''));
if (!rows.length) { console.error('CSV 为空'); process.exit(1); }
const head = rows[0].map((s) => s.trim());
const idx = (name) => head.indexOf(name);
const col = {
  site: idx('site'), location_id: idx('location_id'), lat: idx('lat'), lng: idx('lng'),
  count: idx('count'), basis: idx('basis'), photo_url: idx('photo_url'), thumb_url: idx('thumb_url'),
  rep_source: idx('rep_source'), system: idx('system'), city_id: idx('city_id'), note: idx('note'),
};
const get = (r, k) => (col[k] >= 0 ? String(r[col[k]] ?? '').trim() : '');

/* 三站域名归一：采集端可能写 host、也可能写带协议的 URL */
function normSite(s) {
  const d = String(s || '').toLowerCase().replace(/^https?:\/\//, '').split('/')[0];
  if (!d) return '';
  if (d.includes('transphoto')) return 'transphoto.org';
  if (d.includes('busphoto')) return 'busphoto.eu';
  if (d.includes('fotobus')) return 'fotobus.msk.ru';
  return d;
}

const incoming = [];
let skipped = 0;
for (const r of rows.slice(1)) {
  const lat = Number(get(r, 'lat'));
  const lng = Number(get(r, 'lng'));
  const site = normSite(get(r, 'site'));
  if (!site || !Number.isFinite(lat) || !Number.isFinite(lng)) { skipped++; continue; }
  const count = Number(get(r, 'count')) || 1;
  const noteParts = [];
  const basis = get(r, 'basis');
  if (basis && basis !== 'exact_coord') noteParts.push(`粒度:${basis}`);
  const rep = get(r, 'rep_source');
  if (rep === 'nearest_single_photo' || rep === 'none') noteParts.push(`代表图为近似(${rep})`);
  const note = [get(r, 'note'), ...noteParts].filter(Boolean).join(' · ');
  incoming.push({
    lat: +lat.toFixed(6),
    lng: +lng.toFixed(6),
    count,
    site,
    location_id: get(r, 'location_id'),
    system: get(r, 'system'),
    city_id: get(r, 'city_id'),
    cell_id: get(r, 'cell_id'),
    note,
    photo: get(r, 'photo_url'),
    thumb: get(r, 'thumb_url'),
  });
}

/* 键必须跨批次稳定：新版格子用服务端 cell_id，旧版用原始坐标（6 位小数） */
const keyOf = (o) =>
  o.site + '|' + (o.cell_id ? 'c:' + o.cell_id : `${o.lat.toFixed(6)},${o.lng.toFixed(6)}`);

const old = fs.existsSync(TARGET) ? JSON.parse(fs.readFileSync(TARGET, 'utf8')) : [];
const wasArray = Array.isArray(old);
const base = wasArray ? old : [];
if (!wasArray) console.warn('提示：原文件不是数组，按数组处理');

const map = new Map(base.map((o) => [keyOf(o), o]));
let added = 0, updated = 0;
for (const o of incoming) {
  const k = keyOf(o);
  const prev = map.get(k);
  if (!prev) { map.set(k, o); added++; continue; }
  const prevCount = Number(prev.count) || 0;
  const bigger = o.count > prevCount;
  if (bigger || (o.photo && prev.photo !== o.photo && o.count >= prevCount)) {
    map.set(k, {
      ...prev,
      lat: o.lat, lng: o.lng,
      count: Math.max(prevCount, o.count),
      photo: bigger ? (o.photo || prev.photo) : (prev.photo || o.photo),
      thumb: bigger ? (o.thumb || prev.thumb) : (prev.thumb || o.thumb),
      system: prev.system || o.system,
      city_id: prev.city_id || o.city_id,
      cell_id: prev.cell_id || o.cell_id,
      note: prev.note || o.note,
    });
    updated++;
  }
}

let out = [...map.values()];
if (REPLACE) {
  const sites = new Set(incoming.map((o) => o.site));
  out = out.filter((o) => !sites.has(o.site) || incoming.some((i) => keyOf(i) === keyOf(o)));
}
out.sort((a, b) => String(a.site).localeCompare(String(b.site)) || a.lat - b.lat || a.lng - b.lng);

/* 写回前按站统一重编号，保证 location_id 唯一（页面不依赖它，只作为人读的位置编号） */
const PREFIX = { 'transphoto.org': 'TP', 'busphoto.eu': 'BP', 'fotobus.msk.ru': 'FP' };
const seq = {};
out = out.map((o) => {
  const p = PREFIX[o.site] || 'XX';
  seq[p] = (seq[p] || 0) + 1;
  return { ...o, location_id: `${p}-${String(seq[p]).padStart(5, '0')}` };
});

const bySite = {};
for (const o of out) bySite[o.site] = (bySite[o.site] || 0) + 1;
const sumCount = out.reduce((s, o) => s + (Number(o.count) || 0), 0);

console.log(`来源 CSV：${CSV}`);
console.log(`读入 ${rows.length - 1} 行，有效 ${incoming.length} 条${skipped ? `（跳过 ${skipped} 条无坐标/无站点）` : ''}`);
console.log(`新增 ${added} · 更新 ${updated} · 合并后 ${out.length} 个位置 / ${sumCount} 张`);
console.log('分站：' + Object.entries(bySite).map(([k, v]) => `${k} ${v}`).join(' · '));

if (DRY) { console.log('\n--dry：未写文件。'); process.exit(0); }

const backup = TARGET.replace(/\.json$/, `.bak-${new Date().toISOString().slice(0, 10)}.json`);
if (fs.existsSync(TARGET) && !fs.existsSync(backup)) fs.copyFileSync(TARGET, backup);
fs.writeFileSync(TARGET, JSON.stringify(out), 'utf8');
console.log(`已写入 ${path.relative(ROOT, TARGET)}` + (fs.existsSync(backup) ? `（备份 ${path.basename(backup)}）` : ''));
