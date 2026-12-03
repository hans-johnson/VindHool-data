'use strict';
/**
 * 导出《车型名优化表》（只读，不改任何数据）
 *
 * 从最终内联数据 data/_fleet-compact.json 汇总所有「车型 + 底盘 + 简称」组合，
 * 带上台数和示例车号，输出成 CSV 供人工在 Excel 里改名。
 *
 * 流程：
 *   node tools/model-review.js                 # 导出 data/_model-review.csv
 *   （在 Excel 里填「新车型」「新简称」两列并保存为 CSV）
 *   node tools/apply-model-review.js --build   # 回写覆盖表并重建、体检
 *
 * 用法：node tools/model-review.js
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'data', '_fleet-compact.json');
const OUT = path.join(ROOT, 'data', '_model-review.csv');
const OLD = path.join(ROOT, 'data', '_model-review.csv');

if (!fs.existsSync(SRC)) {
  console.error('找不到 data/_fleet-compact.json，先跑 node tools/build-web.js --dump-fleet');
  process.exit(1);
}

const fc = JSON.parse(fs.readFileSync(SRC, 'utf8'));

/* 上一版表里已填的内容要保留，否则每次重新导出都会把你改的字冲掉 */
const prevFilled = new Map();
if (fs.existsSync(OLD)) {
  const lines = fs.readFileSync(OLD, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).slice(1);
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === ',') { cells.push(cur); cur = ''; }
      else cur += ch;
    }
    cells.push(cur);
    /* 列序：序号,台数,车型,底盘,简称,示例号,新车型,新简称,备注 */
    const body = String(cells[2] || '').trim();
    const chassis = String(cells[3] || '').trim();
    const nb = String(cells[6] || '').trim();
    const na = String(cells[7] || '').trim();
    const note = String(cells[8] || '').trim();
    if (nb || na || note) prevFilled.set(`${body}||${chassis}`, { nb, na, note });
  }
}

const c = new Map();
for (const [no, r] of Object.entries(fc)) {
  const body = String(r[0] || '').trim();
  const chassis = String(r[10] || '').trim();
  const abbr = String(r[14] || '').trim();
  const k = `${body}||${chassis}||${abbr}`;
  if (!c.has(k)) c.set(k, { body, chassis, abbr, n: 0, nos: [] });
  const e = c.get(k);
  e.n++;
  if (e.nos.length < 3) e.nos.push(no);
}
const arr = [...c.values()].sort((a, b) => b.n - a.n || a.body.localeCompare(b.body));

const esc = (s) => '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"';
const lines = ['序号,台数,车型(当前),底盘,简称(当前),示例车号,新车型(填这里),新简称(填这里),备注'];
let kept = 0;
arr.forEach((e, i) => {
  const prev = prevFilled.get(`${e.body}||${e.chassis}`) || { nb: '', na: '', note: '' };
  if (prev.nb || prev.na || prev.note) kept++;
  lines.push([i + 1, e.n, esc(e.body), esc(e.chassis), esc(e.abbr), esc(e.nos.join(' ')), esc(prev.nb), esc(prev.na), esc(prev.note)].join(','));
});
fs.writeFileSync(OUT, '\uFEFF' + lines.join('\r\n'), 'utf8');

console.log(`已导出 ${path.relative(ROOT, OUT)}`);
console.log(`共 ${arr.length} 种「车型 + 底盘」组合，覆盖 ${Object.keys(fc).length} 条记录`);
if (kept) console.log(`保留了上一版已填的 ${kept} 行修改`);

/* 顺手把可疑项点出来，便于优先处理 */
const odd = arr.filter((e) => !e.body || /[\u0400-\u04FF]/.test(e.body) || /^(U|\?)/.test(e.abbr) || (!e.abbr && e.n >= 2));
if (odd.length) {
  console.log(`\n可疑项 ${odd.length} 个（俄文原名 / 简称乱码 / 无简称）：`);
  for (const e of odd.slice(0, 30)) {
    console.log(`  ${String(e.n).padStart(4)}  [${e.body || '(空)'}]  底盘=${e.chassis || '-'}  简称=${e.abbr || '(空)'}`);
  }
  if (odd.length > 30) console.log(`  … 另有 ${odd.length - 30} 个`);
}
