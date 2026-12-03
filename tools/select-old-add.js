'use strict';
/**
 * 老车重查结果筛选：只把「有可信在役证据」的补进库。
 *
 * 判据（两者取并集）：
 *   1. zone01 在线记录的 from 比旧缓存新、且 >= 2020 → 车号被新车重用（如 3185 = 2026 E-Way）
 *   2. fotobus 照片有 >= 2020 的近照 → 用户判据「没退就该有近照」，有近照视为在役
 * 其余（zone01 仍写老日期、照片无近照）视为已退役，不补。
 *
 * 用法：node tools/select-old-add.js
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const P = (f) => path.join(ROOT, f);
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(P(f), 'utf8')); } catch (e) { return d; } };

const gap = read('data/_cachegap.json', []);
const recheck = read('data/_zone01-add-allold.json', {});
const photo = read('data/_old-fotobus-check.json', {});
const db = read('data/zone01-fleet.json', {});

const gapByNo = Object.fromEntries(gap.map((r) => [r.no, r]));
const out = {};
const stats = { reused: 0, recentPhoto: 0, retired: 0, already: 0, noHit: 0 };
const reasons = {};

for (const [no, rec] of Object.entries(recheck)) {
  if (!rec) { stats.noHit++; continue; }
  if (db[no]) { stats.already++; continue; }
  const g = gapByNo[no] || {};
  const zFrom = String(rec.from || '');
  const gFrom = String(g.from || '');
  const p = photo[no] || {};
  const photoDate = String(p.photoDate || '');

  let why = '';
  if (zFrom >= '2020-01-01' && zFrom > gFrom) {
    why = `车号重用/新在役：缓存 ${gFrom || '空'} → zone01 ${zFrom}`;
    stats.reused++;
  } else if (photoDate >= '2020-01-01') {
    why = `近照在役证据：fotobus ${photoDate}`;
    stats.recentPhoto++;
  } else {
    why = `未见可信在役证据（zone01 ${zFrom}，最后照片 ${photoDate || '无'}）→ 视为退役`;
    stats.retired++;
  }
  reasons[no] = why;
  if (why.startsWith('未见')) continue;
  out[no] = rec;
}

fs.writeFileSync(P('data/_zone01-add-final-old.json'), JSON.stringify(out, null, 1));
fs.writeFileSync(P('data/_old-add-decisions.json'), JSON.stringify(reasons, null, 1));
console.log(`命中 ${Object.keys(recheck).length}：车号重用/新在役 ${stats.reused}，近照在役 ${stats.recentPhoto}，视为退役 ${stats.retired}，已在库 ${stats.already}，未命中 ${stats.noHit}`);
console.log(`建议补录 ${Object.keys(out).length} 条 → data/_zone01-add-final-old.json`);
for (const [no, r] of Object.entries(out)) console.log(`  ${no} ${r.plate} ${r.from} ${r.body} | ${reasons[no]}`);
