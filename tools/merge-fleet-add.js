'use strict';
/**
 * 把「重抓结果」合并进 data/zone01-fleet.json，并按用户规则修正车型 + 补简称。
 *
 * 车型规范来自 data/fleet-body-map.json（zone01 原值 → 规范写法 + 简称）；
 * 表里没有的写法走兜底规则（品牌前缀统一、去 new、双空格、Lion's City→NLC…），
 * 简称再按型号核心推。已有车号一条都不覆盖 —— 用户改过的记录必须原样保留。
 *
 * 用法：
 *   node tools/merge-fleet-add.js --in=data/zone01-add.json --dry-run
 *   node tools/merge-fleet-add.js --in=data/zone01-add.json
 */
const fs = require('fs');
const path = require('path');
const { normModel } = require('./model-name.js');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const argOf = (k, d) => {
  const a = args.find((x) => x.startsWith('--' + k + '='));
  return a ? a.slice(k.length + 3) : d;
};
const IN = path.join(ROOT, argOf('in', 'data/zone01-add.json'));
const TARGET = path.join(ROOT, argOf('out', 'data/zone01-fleet.json'));
const DRY = args.includes('--dry-run');

const MAP_FILE = path.join(ROOT, 'data', 'fleet-body-map.json');
const map = (JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')).map) || {};

const tidy = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/** 兜底：品牌前缀统一 + 去 new + 系列名缩写 */
function tidyBody(raw) {
  let s = tidy(raw);
  s = s
    .replace(/^VDL Bus & Coach\s+/i, 'VDL ')
    .replace(/^Mercedes-Benz\s+/i, 'MB ')
    .replace(/^Iveco\s+/i, 'IVECO ')
    .replace(/^Volvo\s+/i, 'VOLVO ')
    .replace(/^Scania\s+/i, 'SCANIA ')
    .replace(/^Higer\s+/i, 'HIGER ')
    .replace(/^Irizar\s+/i, 'IRIZAR ')
    .replace(/^Van Hool\s+new\s*/i, 'Van Hool ')
    .replace(/^Van Hool\s+new(?=[A-Z])/i, 'Van Hool ')
    .replace(/Lion's City/i, 'NLC')
    .replace(/Citea II\b/i, 'Citea 2')
    .replace(/Citea III\b/i, 'Citea 3')
    .replace(/Citaro C2\b/i, 'Citaro 2');
  return tidy(s);
}

/** 兜底简称：从规范写法里取型号核心 */
function guessAbbr(body) {
  let m;
  if ((m = /\b(AG?\d{2,3}[A-Z]{0,2})\b/.exec(body))) return m[1];       // Van Hool A330 / AG300
  if (/eCitaro\s*G/i.test(body)) return 'eC';
  if (/eCitaro/i.test(body)) return 'eC';
  if ((m = /Citaro\s+(\d(?:\.\d)?)/i.exec(body))) return 'C' + m[1];
  if ((m = /\bNLC\s+([0-9A-Z]{1,5})/i.exec(body))) return m[1].toUpperCase();
  if ((m = /Citea\s+\d?\s*(SLFA|SLE|SLF|LLE|LE|LF)/i.exec(body))) return m[1].toUpperCase();
  if (/Citywide/i.test(body)) return 'Ctw';
  if (/Crossway/i.test(body)) return 'Xwy';
  if (/E-Way/i.test(body)) return 'Ewy';
  if (/Urbos/i.test(body)) return 'CAF';
  if (/Flexity/i.test(body)) return 'BBD';
  if (/PCC/i.test(body)) return 'PCC';
  if ((m = /\b(MGT6)\b/i.exec(body))) return 'MGT6';
  if (/Sprinter/i.test(body)) return 'Spr';
  const toks = body.split(' ');
  const last = toks[toks.length - 1] || '';
  return last.length <= 6 ? last : last.slice(0, 4);
}

function normalize(rec) {
  const raw = tidy(rec.body);
  if (!raw) return { body: '', abbr: rec.abbr || '' };
  /* MAN Lion's City 与有轨电车有专门的判定（要看底盘型号），先走它，再查映射表 */
  const spec = normModel(raw, rec.chassis);
  if (spec) return { body: spec.body, abbr: spec.abbr };
  const hit = map[raw];
  const body = hit ? hit[0] : tidyBody(raw);
  const abbr = (hit && hit[1]) || rec.abbr || guessAbbr(body);
  return { body, abbr };
}

if (require.main === module) {
  if (!fs.existsSync(IN)) { console.error('没有输入文件：' + IN); process.exit(1); }
  const add = JSON.parse(fs.readFileSync(IN, 'utf8'));
  const cur = JSON.parse(fs.readFileSync(TARGET, 'utf8'));

  const out = { ...cur };
  const added = [];
  const skipped = [];
  const byBody = new Map();
  for (const [no, rec] of Object.entries(add)) {
    if (!rec) continue;                       // 未命中，不建空记录
    if (out[no]) { skipped.push(no); continue; }   // 已有记录一律不动（用户可能手改过）
    const n = normalize(rec);
    out[no] = {
      zhid: rec.zhid || '',
      plate: rec.plate || '',
      body: n.body,
      chassis: tidy(rec.chassis),
      operator: rec.operator || '',
      opNo: rec.opNo || '',
      from: rec.from || '',
      to: rec.to || '',
      url: rec.url || '',
      abbr: n.abbr,
    };
    added.push(no);
    const k = n.body || '(空)';
    const cell = byBody.get(k) || { n: 0, abbr: n.abbr };
    cell.n++;
    byBody.set(k, cell);
  }

  console.log(`输入 ${Object.keys(add).length} 条（有效 ${Object.keys(add).filter((k) => add[k]).length}）`);
  console.log(`新增 ${added.length} 条，已有跳过 ${skipped.length} 条`);
  console.log('车型分布：');
  for (const [b, o] of [...byBody.entries()].sort((a, b2) => b2[1].n - a[1].n)) {
    console.log(`  ${String(o.n).padStart(4)} | ${b} | ${o.abbr || ''}`);
  }
  if (DRY) { console.log('（dry-run，不写文件）'); process.exit(0); }
  fs.writeFileSync(TARGET, JSON.stringify(out));
  console.log(`写回 ${path.relative(ROOT, TARGET)}：${Object.keys(out).length} 个车号`);
}

module.exports = { tidyBody, guessAbbr, normalize };
