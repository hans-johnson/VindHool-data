'use strict';
/**
 * 把《车型名优化表》回写成覆盖规则
 *
 * 支持两种填法：
 *   A. 直接改「车型(当前)」「底盘」「简称(当前)」三列（在表上原地改）
 *   B. 另填「新车型」「新简称」两列（保留原值便于对照）
 * 两种混用也可以。
 *
 * 原值从基准快照 data/_model-review-baseline.json 取（导出时落盘），所以表被排序、
 * 甚至原列被改写都不影响比对——靠「序号」列对齐，序号是导出时的行号，排序时跟着行走。
 *
 * 输出 data/model-override.json，构建时由 tools/build-web.js 最后一道应用。
 *
 * 用法：
 *   node tools/apply-model-review.js            # 只生成覆盖表
 *   node tools/apply-model-review.js --build    # 生成后重建页面并体检
 *   node tools/apply-model-review.js --dry      # 只打印将产生的改动，不写文件
 */
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const CSV = path.join(ROOT, 'data', '_model-review.csv');
const BASE = path.join(ROOT, 'data', '_model-review-baseline.json');
const OUT = path.join(ROOT, 'data', 'model-override.json');
const DRY = process.argv.includes('--dry');

if (!fs.existsSync(CSV)) {
  console.error('找不到 ' + path.relative(ROOT, CSV) + '，先跑 node tools/model-review.js');
  process.exit(1);
}

/* ---------- 基准：导出时的原始组合表 ---------- */
function buildBaseline() {
  const dump = path.join(ROOT, 'data', '_fleet-compact.json');
  if (!fs.existsSync(dump)) throw new Error('缺少 data/_fleet-compact.json，先跑 node tools/build-web.js --dump-fleet');
  const fc = JSON.parse(fs.readFileSync(dump, 'utf8'));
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
  const rows = [...c.values()].sort((a, b) => b.n - a.n || a.body.localeCompare(b.body));
  return { generatedAt: new Date().toISOString(), total: Object.keys(fc).length, rows };
}

let baseline;
if (fs.existsSync(BASE)) {
  baseline = JSON.parse(fs.readFileSync(BASE, 'utf8'));
  console.log(`基准快照：${baseline.rows.length} 行（导出于 ${String(baseline.generatedAt).slice(0, 19).replace('T', ' ')}）`);
} else {
  baseline = buildBaseline();
  fs.writeFileSync(BASE, JSON.stringify(baseline, null, 1), 'utf8');
  console.log(`未找到基准快照，已按当前数据重建：${baseline.rows.length} 行`);
}
baseline.rows.forEach((e, i) => { e.seq = i + 1; });

/* ---------- CSV ---------- */
function parseCsv(text) {
  const src = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r') { /* skip */ }
    else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else field += ch;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => String(x).trim()));
}

const raw = parseCsv(fs.readFileSync(CSV, 'utf8'));
const head = raw.shift().map((s) => s.trim());
const idx = (name) => {
  const i = head.indexOf(name);
  if (i < 0) throw new Error(`表头缺列「${name}」，实际：${head.join(' / ')}`);
  return i;
};
const I_SEQ = idx('序号');
const I_N = head.indexOf('台数');
const I_BODY = idx('车型(当前)');
const I_CH = idx('底盘');
const I_ABBR = idx('简称(当前)');
const I_NOS = head.indexOf('示例车号');
const I_NB = head.indexOf('新车型(填这里)');
const I_NA = head.indexOf('新简称(填这里)');

const bySeq = new Map();
for (const r of raw) {
  const seq = Number(String(r[I_SEQ] || '').trim());
  if (!seq) continue;
  if (bySeq.has(seq)) console.log(`⚠ 序号 ${seq} 出现多次，只取最后一次`);
  bySeq.set(seq, {
    body: String(r[I_BODY] || '').trim(),
    chassis: String(r[I_CH] || '').trim(),
    abbr: String(r[I_ABBR] || '').trim(),
    nos: I_NOS >= 0 ? String(r[I_NOS] || '').trim() : '',
    n: I_N >= 0 ? Number(String(r[I_N] || '0').trim()) || 0 : 0,
    newBody: I_NB >= 0 ? String(r[I_NB] || '').trim() : '',
    newAbbr: I_NA >= 0 ? String(r[I_NA] || '').trim() : '',
  });
}

/* ---------- 对齐检查 ---------- */
const missing = baseline.rows.filter((e) => !bySeq.has(e.seq));
const extra = [...bySeq.keys()].filter((s) => s > baseline.rows.length || s < 1);
console.log(`表里读到 ${bySeq.size} 行，基准 ${baseline.rows.length} 行`);
if (missing.length) {
  console.log(`⚠ 基准有 ${missing.length} 行在表里找不到（序号缺失），这些行不会产生规则：`);
  for (const e of missing.slice(0, 8)) console.log(`     #${e.seq} ${e.body}`);
}
if (extra.length) console.log(`⚠ 表里有 ${extra.length} 个序号超出基准范围：${extra.slice(0, 8).join(',')}`);

/* 用「示例车号」和「台数」做二次校验，防止序号被改动导致错位 */
let nosDrift = 0;
let nDrift = 0;
for (const e of baseline.rows) {
  const u = bySeq.get(e.seq);
  if (!u) continue;
  if (u.nos && u.nos !== e.nos.join(' ')) nosDrift++;
  if (u.n && u.n !== e.n) nDrift++;
}
if (nosDrift) console.log(`⚠ ${nosDrift} 行的「示例车号」与基准不一致——若你手动改过这列可忽略，否则说明行错位了`);
if (nDrift) console.log(`⚠ ${nDrift} 行的「台数」与基准不一致（同上，仅提示）`);

/* ---------- 生成规则 ---------- */
const byKey = {};
const byBody = {};
const changes = [];
let noop = 0;

/* 先按车型名分组，判断能否生成整体规则（byBody）：同名的所有行都改成了同一结果 */
const group = new Map();
for (const e of baseline.rows) {
  if (!group.has(e.body)) group.set(e.body, []);
  group.get(e.body).push(e);
}

function targetOf(e, u) {
  /* 「原地改」模式下，表里的三列就是最终值——导出时已经填好了原值，改了哪个哪个变，
     空着就是空。不能把空当「没改」，否则用户刻意清空简称/底盘的操作会被静默吃掉。
     「新车型」「新简称」两列作为补充手段，填了则优先。 */
  const body = u.newBody || u.body || e.body;
  const abbr = u.newAbbr !== '' ? u.newAbbr : u.abbr;
  const chassis = u.chassis;
  return { body, abbr, chassis };
}

for (const [body, list] of group) {
  const results = list.map((e) => {
    const u = bySeq.get(e.seq);
    return u ? { e, u, t: targetOf(e, u) } : null;
  }).filter(Boolean);
  const allMoved = results.length === list.length
    && results.every((r) => r.t.body !== r.e.body || r.t.abbr !== r.e.abbr || r.t.chassis !== r.e.chassis);
  const sameBody = new Set(results.map((r) => r.t.body)).size === 1;
  const sameAbbr = new Set(results.map((r) => r.t.abbr)).size === 1;
  const sameChassis = new Set(results.map((r) => r.t.chassis)).size === 1;
  /* 整体规则只在「三个字段都一致」时生成；底盘通常各不相同（或部分清空），所以多数会走 byKey */
  if (allMoved && sameBody && sameAbbr && sameChassis) {
    const t = results[0].t;
    byBody[body] = { body: t.body, abbr: t.abbr, chassis: t.chassis };
    const parts = [];
    if (t.body !== body) parts.push(`车型→${t.body}`);
    if (t.abbr !== results[0].e.abbr) parts.push(`简称→${t.abbr || '(空)'}`);
    if (t.chassis !== results[0].e.chassis) parts.push(t.chassis ? `底盘→${t.chassis}` : '底盘清空');
    changes.push({
      scope: '全车型', from: body, chassis: results[0].e.chassis || '(空)', parts,
      n: list.reduce((s, x) => s + x.n, 0),
    });
    continue;
  }
  for (const { e, t } of results) {
    if (t.body === e.body && t.abbr === e.abbr && t.chassis === e.chassis) { noop++; continue; }
    const key = `${e.body}||${e.chassis}||${e.abbr}`;
    const rule = {};
    const parts = [];
    if (t.body !== e.body) { rule.body = t.body; parts.push(`车型「${e.body}」→「${t.body}」`); }
    if (t.abbr !== e.abbr) { rule.abbr = t.abbr; parts.push(`简称「${e.abbr || '空'}」→「${t.abbr || '空'}」`); }
    if (t.chassis !== e.chassis) { rule.chassis = t.chassis; parts.push(t.chassis ? `底盘「${e.chassis}」→「${t.chassis}」` : `底盘清除「${e.chassis}」`); }
    byKey[key] = rule;
    changes.push({ scope: '单变体', from: e.body, chassis: e.chassis || '(空)', parts, n: e.n });
  }
}

const totalCars = changes.reduce((s, c) => s + c.n, 0);
console.log(`\n生成规则：byBody ${Object.keys(byBody).length} 条 · byKey ${Object.keys(byKey).length} 条，覆盖 ${totalCars} 台`);
console.log(`未改动 ${noop} 行\n`);
for (const c of changes.slice(0, 45)) {
  const tag = c.scope === '全车型' ? '全' : '单';
  const where = c.scope === '全车型' ? c.from : `${c.from}${c.chassis !== '(空)' ? ' / ' + c.chassis : ''}`;
  console.log(`  [${tag}] ${where}   ${c.parts.join('  ')}   (${c.n} 台)`);
}
if (changes.length > 45) console.log(`  … 另有 ${changes.length - 45} 条`);

if (DRY) {
  console.log('\n--dry：未写文件。');
  process.exit(0);
}

const payload = {
  _说明: '人工车型名覆盖表。构建时最后一道应用，优先级高于 zone01 原名、transphoto 原名、busphoto 旧库名和 normModel 自动归一。',
  _用法: 'byKey 键为「车型||底盘||简称」，精确到一行；byBody 按车型名整体匹配。byKey 优先。值为 {body, abbr, chassis}，只写要改的字段；chassis 写成空字符串表示清空。',
  _来源: '由 tools/apply-model-review.js 从 data/_model-review.csv 生成，基准 data/_model-review-baseline.json。',
  _生成时间: new Date().toISOString(),
  byKey,
  byBody,
};
fs.writeFileSync(OUT, JSON.stringify(payload, null, 1), 'utf8');
console.log(`\n已写入 ${path.relative(ROOT, OUT)}`);

if (process.argv.includes('--build')) {
  console.log('\n重建页面…');
  execSync('node tools/build-web.js --dump-fleet', { cwd: ROOT, stdio: 'inherit' });
  console.log('\n体检…');
  execSync('node tools/verify-fleet.js', { cwd: ROOT, stdio: 'inherit' });
  console.log('\n提示：基准快照仍是最初导出的那份。若要继续在表上改，先跑 node tools/model-review.js 重新导出（会带上新基准）。');
}
