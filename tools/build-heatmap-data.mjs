// 把 heatmap_locations.csv 转成 data/heatmap-locations.json（保留展示需要的字段）
// 用法: node tools/build-heatmap-data.mjs <csv路径> [输出路径]
import fs from 'fs';
import path from 'path';

const src = process.argv[2] || 'C:/Users/PHANT/WorkBuddy AI/2026-11-09-13-06-33/heatmap_locations.csv';
const out = process.argv[3] || path.join(process.cwd(), 'data', 'heatmap-locations.json');

// 极简 RFC4180 CSV 解析（支持引号转义与字段内逗号）
function parseCSV(text) {
  const rows = [];
  let i = 0, n = text.length;
  while (i < n) {
    const row = [];
    let field = '';
    while (i < n) {
      let c = text[i];
      if (c === '"') {
        i++;
        while (i < n) {
          if (text[i] === '"') {
            if (text[i + 1] === '"') { field += '"'; i += 2; }
            else { i++; break; }
          } else { field += text[i++]; }
        }
      } else if (c === ',' || c === '\n' || c === '\r') {
        row.push(field); field = '';
        if (c === '\n' || c === '\r') {
          if (c === '\r' && text[i + 1] === '\n') i++;
          i++; break;
        }
        i++;
      } else { field += c; i++; }
    }
    if (row.length && !(row.length === 1 && row[0] === '')) rows.push(row);
  }
  return rows;
}

const raw = fs.readFileSync(src, 'utf8').replace(/^﻿/, '');
const rows = parseCSV(raw);
const header = rows[0].map(h => h.trim());
const idx = {};
header.forEach((h, k) => idx[h] = k);

const out2 = [];
let missing = 0;
for (let r = 1; r < rows.length; r++) {
  const c = rows[r];
  const lat = parseFloat(c[idx.lat]); const lng = parseFloat(c[idx.lng]);
  const count = parseInt(c[idx.count], 10);
  if (!isFinite(lat) || !isFinite(lng)) { missing++; continue; }
  const thumb = (c[idx.thumb_url] || '').trim();
  const photo = (c[idx.photo_url] || '').trim();
  if (!photo) missing++;
  out2.push({
    lat: +lat.toFixed(6), lng: +lng.toFixed(6),
    count: isFinite(count) ? count : 1,
    site: c[idx.site] || '', location_id: c[idx.location_id] || '',
    system: c[idx.system] || '', city_id: c[idx.city_id] || '',
    note: c[idx.note] || '',
    photo, thumb,
  });
}
fs.mkdirSync(path.dirname(out), { recursive: true });
// 按 count 降序，便于前端取 Top-N
out2.sort((a, b) => b.count - a.count);
fs.writeFileSync(out, JSON.stringify(out2));
const maxc = out2.reduce((m, x) => Math.max(m, x.count), 0);
console.log(`写入 ${out}: ${out2.length} 条, 跳过 ${missing} 条; count 范围 1..${maxc}`);
