/* 把 Excel/CSV 手改结果写回 data/zone01-fleet.json
   规则：
   - 按「车号」定位记录，只覆盖表里非空的单元格；留空的字段保持 JSON 原值
   - 不新增/删除字段，不改其它车号，不清理数据
   - 原记录为 null 且表里填了内容时，才按标准结构补建一条（车号 → 新记录）
   用法：
     node tools/import-fleet.js --dry-run        只报告将改动哪些车号
     node tools/import-fleet.js                  实际写回
     node tools/import-fleet.js --in=data/xxx.csv --dry-run
   默认清洗：车型全称开头连续重复的品牌词组去掉一次
     （如 "Van Hool Van Hool A300" → "Van Hool A300"），因为可编辑表里仍留着这类重复值，
     不清洗的话每次导入都会重新写回；用 --no-dedup-prefix 可关闭。
   可选开关（默认关闭，避免误伤历史数据）：
     --clear-empty-chassis   Excel「底盘」列为空时写回清空（用于整列作废）
     --allow-new            允许表里新增的车号（JSON 里原本没有）建记录，必须填了车型才建
   优先读 data/fleet-editable.xlsx，不存在时退回 data/fleet-editable.csv */
const fs = require('fs');
const path = require('path');
const { readXlsx, readCsv } = require('./xlsx-lite');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const clearEmptyChassis = args.includes('--clear-empty-chassis');
const allowNew = args.includes('--allow-new');
const dedupPrefix = !args.includes('--no-dedup-prefix');
const inArg = (args.find((a) => a.startsWith('--in=')) || '').slice(5);
const target = inArg ? path.resolve(ROOT, inArg) : path.join(DATA, 'fleet-editable.xlsx');

/* 新建记录按普通 zone01 记录的字段集合（不含 src；src 只属于 transphoto 电车）
   abbr = 表里的「简称」列，车辆显示用；为空时界面回落到车型全称 */
const KEY_ORDER = ['zhid', 'plate', 'body', 'chassis', 'operator', 'opNo', 'from', 'to', 'url', 'abbr'];
const COL = { 车号: 'no', 车牌: 'plate', 运营商: 'operator', 简称: 'abbr', 车型: 'body', 底盘: 'chassis', 服役起: 'from', 服役止: 'to' };

/* 表头匹配：允许带括号后缀，如「车型(body)」，也容忍被 Excel 改写成「车型（body）」 */
function colKey(header) {
  const h = String(header || '').trim();
  for (const [cn, key] of Object.entries(COL)) {
    if (h === cn) return key;
    // 允许「车型(body)」「车型（body）」，但「车型来源(…)」这类前缀相同的列不算
    const rest = h.slice(cn.length);
    if (h.startsWith(cn) && (/^[（(]/.test(rest))) return key;
  }
  return '';
}
/* 用户在 Excel 里输入 2024-02-20 时可能被存成日期序列号，这里还原成 yyyy-mm-dd */
function normValue(key, v) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return '';
  if ((key === 'from' || key === 'to') && /^\d{4,6}(\.\d+)?$/.test(s)) {
    const n = Math.round(Number(s));
    if (n > 20000 && n < 80000) {
      const d = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
      return d.toISOString().slice(0, 10);
    }
  }
  return s;
}
/* 批量给车型名加品牌前缀时可能叠加一次：开头 1~2 个词与紧接的等长片段完全相同，
   就去掉前一段（"Van Hool Van Hool A300" → "Van Hool A300"）。默认生效，--no-dedup-prefix 可关闭。 */
function cleanBody(s) {
  const w = s.split(/\s+/);
  for (let k = 2; k >= 1; k--) {
    if (w.length < 2 * k) continue;
    if (w.slice(0, k).join(' ').toLowerCase() === w.slice(k, 2 * k).join(' ').toLowerCase()) {
      return w.slice(k).join(' ');
    }
  }
  return s;
}

if (!fs.existsSync(target)) {
  console.error(`找不到输入文件：${target}`);
  process.exit(1);
}
const table = target.toLowerCase().endsWith('.csv') ? readCsv(target) : readXlsx(target);
if (!table.length) {
  console.error('表是空的');
  process.exit(1);
}
const header = table[0];
const colOf = {};
header.forEach((h, i) => { const k = colKey(h); if (k) colOf[k] = i; });
if (colOf.no === undefined) {
  console.error('表头里找不到「车号」列');
  process.exit(1);
}

const jsonPath = path.join(DATA, 'zone01-fleet.json');
const db = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
const changes = [];   // { no, fields: {k: [old,new]}, created }
const skipped = [];   // 表里有、但 zone01-fleet.json 里没有的车号（不擅自新增记录）
for (const row of table.slice(1)) {
  const no = normValue('no', row[colOf.no]);
  if (!no) continue;
  if (!Object.prototype.hasOwnProperty.call(db, no) && !allowNew) { skipped.push(no); continue; }
  const rec = db[no];
  const patch = {};
  for (const key of ['plate', 'body', 'chassis', 'operator', 'from', 'to', 'abbr']) {
    if (colOf[key] === undefined) continue;
    let v = normValue(key, row[colOf[key]]);
    if (key === 'body' && v && dedupPrefix) v = cleanBody(v);
    if (!v) {
      /* 默认空单元格不覆盖；--clear-empty-chassis 下底盘列的空 = 显式清空（整列作废） */
      if (clearEmptyChassis && key === 'chassis' && rec && String(rec.chassis || '')) {
        patch.chassis = [rec.chassis, ''];
      }
      continue;
    }
    if (rec) {
      if (String(rec[key] || '') !== v) patch[key] = [rec[key] || '', v];
    } else {
      patch[key] = ['', v];
    }
  }
  const keys = Object.keys(patch);
  if (!keys.length) continue;
  if (!rec) {
    if (!patch.body) continue;                   // 空记录只在填了车型时才补建
    const fresh = {};
    for (const k of KEY_ORDER) fresh[k] = '';
    for (const k of keys) fresh[k] = patch[k][1];
    changes.push({ no, created: true, fields: patch });
  } else {
    changes.push({ no, created: false, fields: patch });
  }
}

const fieldCount = changes.reduce((a, c) => a + Object.keys(c.fields).length, 0);
const created = changes.filter((c) => c.created);
console.log(`${dryRun ? '[dry-run] ' : ''}输入：${path.basename(target)}；将改动 ${changes.length} 条记录、${fieldCount} 个字段${created.length ? `；其中补建 ${created.length} 条` : ''}`);
console.log(`  开关：--clear-empty-chassis=${clearEmptyChassis} 允许新车号=${allowNew} 重复前缀清洗=${dedupPrefix}`);
if (skipped.length) console.log(`  跳过 ${skipped.length} 个 JSON 里不存在的车号：${skipped.slice(0, 20).join(', ')}${skipped.length > 20 ? ' …' : ''}`);
const show = changes.slice(0, 60);
for (const c of show) {
  const detail = Object.entries(c.fields).map(([k, [o, n]]) => `${k}: "${o}" → "${n}"`).join('; ');
  console.log(`  ${c.no}${c.created ? '（新建）' : ''}: ${detail}`);
}
if (changes.length > show.length) console.log(`  … 其余 ${changes.length - show.length} 条省略`);

if (dryRun) {
  console.log('未写入文件（--dry-run）');
  process.exit(0);
}
if (!changes.length) {
  console.log('没有需要写回的改动，文件未变');
  process.exit(0);
}
for (const c of changes) {
  if (!db[c.no]) {
    db[c.no] = {};
    for (const k of KEY_ORDER) db[c.no][k] = '';
  }
  for (const [k, [, n]] of Object.entries(c.fields)) db[c.no][k] = n;
}
/* 保持原文件的紧凑格式与字段集合（只覆盖值，不重排已有字段名） */
fs.writeFileSync(jsonPath, JSON.stringify(db), 'utf8');
console.log(`已写回 ${path.relative(ROOT, jsonPath)}：${changes.length} 条记录`);
console.log('下一步：node tools/build-web.js（构建脚本由界面会话负责）');
