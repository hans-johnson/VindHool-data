/* 导出「可 Excel 手改」的车队库：data/fleet-editable.xlsx 与 .csv
   一行一台车（5,634 行），中文表头、冻结首行、自动筛选、列宽；
   所有值按原样导出，不做清洗；问题只写进「备注」列。
   用法：node tools/export-fleet-editable.js */
const fs = require('fs');
const path = require('path');
const { writeXlsx, writeCsv } = require('./xlsx-lite');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'data');
const readJson = (name, dflt) => {
  const p = path.join(DATA, name);
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : dflt;
};

const z01 = readJson('zone01-fleet.json', {});        // 权威源：车型/底盘/车牌/车主/服役起止/链接
const fleet = readJson('fleet.json', { vehicles: {} }).vehicles || {};  // 旧车队库：补据点/城市/照片/来源
const details = readJson('details.json', {});        // busphoto/transphoto 详情：年份、状态、底盘
const fotobus = readJson('fotobus-by-plate.json', {}); // fotobus 照片
const conflicts = readJson('zone01-conflicts.json', []);

/* 与本地库冲突：车号 → 冲突字段集合 */
const conflictMap = {};
for (const c of Array.isArray(conflicts) ? conflicts : []) {
  const no = String(c.no ?? c['车号'] ?? '');
  if (!no) continue;
  (conflictMap[no] = conflictMap[no] || new Set()).add(c.field);
}
const fieldCn = { plate: '车牌', model: '车型', body: '车型', operator: '运营商', chassis: '底盘', from: '服役起', to: '服役止' };

/* 状态：与 build-web.js 的归一规则一致（in / ret / 其余为空） */
function statusText(d) {
  const s = (d && d.s) || '';
  if (/in operation|in service|operational/i.test(s)) return '在线';
  if (/scrapped|out of service|abandoned|dead storage/i.test(s)) return '退役';
  return '在册未上线';
}
/* 车型与底盘重复：归一化后底盘等于车型、或是车型的前缀（Van Hool / Van Hool A12） */
const nz = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
function chassisDup(body, chassis) {
  const b = nz(body), c = nz(chassis);
  return !!b && !!c && (b === c || b.startsWith(c));
}
const isTramName = (s) => /(urbos|hermelijn|albatros|pcc|cgta|flexity|t2000|bombardier|siemens|motor car|tram|моторн|вагон|трамвай)/i.test(String(s || ''));

const HEADER = ['车号', '车牌', '运营商', '简称', '车型(body)', '底盘(chassis)', '服役起', '服役止',
  '方式(公交·电车)', '状态(在线·在册未上线·退役)', '车型来源(zone01·transphoto·本地)',
  '照片链接', 'zone01 车辆页', '备注'];
const WIDTHS = [11, 15, 30, 10, 34, 24, 12, 12, 14, 26, 14, 46, 46, 40];

const nos = Object.keys(z01).sort((a, b) => (Number(a) || 0) - (Number(b) || 0) || String(a).localeCompare(String(b)));
const rows = [HEADER];
const stats = { rows: 0, emptyBody: 0, dupChassis: 0, missing: 0, conflicts: 0, nullRows: 0 };

for (const no of nos) {
  const r = z01[no] || null;                 // null = zone01/transphoto 都没有，回退本地库
  const v = (fleet[no] && fleet[no][0]) || {};
  const d = details[no] || {};
  const fb = fotobus[no] || {};
  const srcLabel = r ? (r.src === 'transphoto' ? 'transphoto' : 'zone01') : '本地';
  const tram = !!r ? (r.src === 'transphoto' || isTramName(r.body)) : (v.site === 'transphoto' || isTramName(v.model));
  const body = r ? (r.body || '') : '';
  const chassis = r ? (r.chassis || '') : '';
  const plate = r ? (r.plate || '') : '';
  const operator = r ? (r.operator || '') : '';
  const from = r ? (r.from || '') : '';
  const to = r ? (r.to || '') : '';
  const photo = (fb && fb.photoUrl) || (v.p || '');
  const notes = [];

  if (!body) { notes.push('车型缺失'); stats.emptyBody++; }
  if (chassisDup(body, chassis)) { notes.push('底盘与车型重复'); stats.dupChassis++; }
  if (!r) { notes.push('无zone01记录'); stats.nullRows++; }
  if (r) {
    if (!plate) notes.push('缺车牌');
    if (!operator) notes.push('缺运营商');
    if (!chassis) notes.push('缺底盘');
    if (!from) notes.push('缺服役起');
    if (notes.some((x) => /^缺/.test(x))) stats.missing++;
  }
  const cf = conflictMap[no];
  if (cf) {
    const fields = [...cf].map((f) => fieldCn[f] || f);
    notes.push(`与本地库冲突(${fields.join('/')})`);
    stats.conflicts++;
  }

  rows.push([no, plate, operator, r ? (r.abbr || '') : '', body, chassis, from, to, tram ? '电车' : '公交',
    statusText(d), srcLabel, photo, r ? (r.url || '') : '', notes.join('；')]);
  stats.rows++;
}

const csvBytes = writeCsv(path.join(DATA, 'fleet-editable.csv'), rows);
const xlsx = writeXlsx(path.join(DATA, 'fleet-editable.xlsx'), rows, { sheetName: '车队', widths: WIDTHS });
console.log(`导出完成：${stats.rows} 行`);
console.log(`  车型为空：${stats.emptyBody} 行`);
console.log(`  底盘与车型重复：${stats.dupChassis} 行`);
console.log(`  字段缺失（缺车牌/运营商/底盘/服役起）：${stats.missing} 行`);
console.log(`  与本地库冲突：${stats.conflicts} 行`);
console.log(`  无 zone01/transphoto 记录（回退本地）：${stats.nullRows} 行`);
console.log(`  xlsx ${xlsx.bytes} 字节；csv ${csvBytes} 字节`);
