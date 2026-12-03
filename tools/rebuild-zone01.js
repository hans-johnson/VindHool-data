'use strict';
/**
 * 离线重建 zone01 车队库
 *
 * 为什么离线：抓取时的每个结果页都已落盘在 data/cache/zone01/raw/<q>.html，
 * 解析规则改了（日期三档、运营商闸门收紧）不需要再打 6800 次请求，直接重放即可。
 * 这样重建是幂等的、可反复跑的，也不会因为站点变动导致两次结果不一致。
 *
 * 唯一不改写的是「手工补录」记录（无 zhid、有 body、无 src）——那是人填的，重放产不出来。
 *
 * 用法：
 *   node tools/rebuild-zone01.js            重建并写回 data/zone01-fleet.json
 *   node tools/rebuild-zone01.js --dry      只报告差异，不写文件
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const P = (...a) => path.join(ROOT, ...a);
const readJSON = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };

const { parseResults, pickHit, toRecord } = require('./zone01-fleet.js');
const { normModel } = require('./model-name.js');
/* 车型规范化走和补录完全同一条链：normModel（MAN/电车）→ fleet-body-map 表 → 兜底规则。
   只用 normModel 的话，BYD / IVECO / MB 这些新车型会带着 zone01 原始写法和空简称入库。 */
const { normalize } = require('./merge-fleet-add.js');

const DRY = process.argv.includes('--dry');
const CD = P('data', 'cache', 'zone01');
const RAW = path.join(CD, 'raw');
const fleet = readJSON(P('data', 'fleet.json'), { vehicles: {} }).vehicles || {};
const cur = readJSON(P('data', 'zone01-fleet.json'), {});
const modelModes = readJSON(P('data', 'model-modes.json'), {});

const OTHER_OPS = /^(stib|mivb|tec|otw|nmvb|sncv|sncb)\b/i;
const BAD = /erfgoed|^unknown\b|\b(PL|NL|DE|FR)-/i;
const OWNER_STOP = new Set(['autobus', 'autobussen', 'autobusbedrijf', 'autocars', 'reizen', 'tours', 'cars', 'coach', 'partners', 'vervoer', 'bussen', 'personenvervoer', 'maatschappij', 'company', 'transport', 'in', 'contract', 'huur', 'rented', 'van', 'der', 'het', 'en', 'nv', 'bvba', 'bv', 'zn', 'zonen', 'zoon', 'co']);
const tok = (s) => new Set(String(s || '').toLowerCase().replace(/\([^)]*\)/g, ' ').replace(/[^a-z0-9]+/g, ' ').split(' ').filter((t) => t.length >= 3 && !OWNER_STOP.has(t)));
const sameOwner = (a, b) => { const A = tok(a), B = tok(b); if (!A.size || !B.size) return false; for (const t of A) if (B.has(t)) return true; return false; };

/* 白名单：沿用旧库已人工核过的运营商（排除别家与不可用主体），新承包商仍按 new 放行待复核 */
const wl = ['De Lijn'];
for (const v of Object.values(cur)) {
  if (!v || !v.operator) continue;
  const o = String(v.operator).trim().replace(/^\s*\([^)]*\)\s*:?\s*/, '');
  if (OTHER_OPS.test(o) || BAD.test(o)) continue;
  if (!wl.includes(o)) wl.push(o);
}

const rawName = (q) => q.replace(/[^a-z0-9]+/gi, '_').slice(0, 60) + '.html';
const pageCache = new Map();
const loadPage = (q) => {
  if (pageCache.has(q)) return pageCache.get(q);
  let r = null;
  try { r = parseResults(fs.readFileSync(path.join(RAW, rawName(q)), 'utf8')); } catch (e) { }
  pageCache.set(q, r);
  return r;
};

const isTramModel = (m) => modelModes[m] === 'tram'
  || (modelModes[m] !== 'bus' && /(urbos|hermelijn|albatros|pcc|cgta|flexity|t2000|bombardier|siemens|motor car|tram)/i.test(String(m || '')));
const localIsTram = (no) => (fleet[no] || []).some((c) => c && (/tram/i.test(String(c.depot || '')) || isTramModel(c.model)));

const out = {};
const report = { total: 0, hit: 0, miss: 0, keptManual: 0, noRaw: 0, rejected: 0, droppedRetired: 0, changed: 0, gained: 0 };
const dropped = [];
const changed = [];
const gained = [];

const cacheFiles = fs.readdirSync(CD).filter((f) => f.endsWith('.json') && !f.startsWith('_'));
for (const f of cacheFiles) {
  const no = f.replace(/\.json$/, '');
  let c;
  try { c = JSON.parse(fs.readFileSync(path.join(CD, f), 'utf8')); } catch (e) { continue; }
  report.total++;

  const old = cur[no] || null;
  /* 手工补录：人和 Excel 填的，重放产不出来，原样保留 */
  if (old && !old.zhid && String(old.body || '').trim() && !old.src) {
    out[no] = old;
    report.keptManual++;
    continue;
  }

  const loc = fleet[no] || [];
  const plates = [...new Set(loc.map((x) => x.plate).filter(Boolean))];
  const model = (loc[0] || {}).model || '';
  const ctx = { ownerWhitelist: wl, localIsTram: localIsTram(no), localPlates: plates };

  const qs = (c.attempts || []).map((a) => a.q).filter(Boolean);
  if (!qs.length) { report.noRaw++; if (old) out[no] = old; continue; }

  let best = null;
  let sawPage = false;
  let reject = '';
  for (const q of qs) {
    const p = loadPage(q);
    if (!p) continue;
    sawPage = true;
    const r = pickHit(p, no, plates[0], model, ctx);
    if (r.pick) { best = toRecord(r.pick); break; }
    if (r.reject) reject = r.reject;
  }

  if (!sawPage) { report.noRaw++; if (old) out[no] = old; continue; }

  if (best) {
    /* 同一台车（zhid 相同）只更新客观档案字段：日期、车牌、车主、链接。
       车型名 body 与简称 abbr 是人工在 fleet-editable.xlsx 里订正过的（MAN LC/NLC 归一、电车简称），
       重放只会拿回 zone01 原文，整条覆盖等于把人工成果冲掉。
       只有 zhid 变了（说明这个号换了另一台车）才整体采用新记录。 */
    if (old && old.zhid && old.zhid === best.zhid) {
      /* 人工改过的车型名原样保留，但过一遍归一——normModel 只动 MAN Lion's City 与有轨电车，
         其余原样返回，所以既能保住人工订正，又能把历史上漏归一的那几条补上。 */
      const keepBody = String(old.body || '').trim() || best.body;
      const keepChassis = String(old.chassis || '').trim() || best.chassis;
      const spec = normalize({ body: keepBody, chassis: keepChassis, abbr: old.abbr });
      out[no] = {
        ...best,
        body: spec.body || keepBody,
        chassis: keepChassis,
        abbr: old.abbr || spec.abbr || best.abbr || '',
      };
    } else {
      /* 换了一台车（或新命中）：zone01 原文要过一遍车型归一，
         否则 MAN Lion's City / Flexity / BYD B12.b 会以原始写法混进来，和已归一的记录并排出现两种写法。 */
      const spec = normalize({ body: best.body, chassis: best.chassis, abbr: best.abbr });
      const normalized = {
        ...best,
        body: spec.body || best.body,
        abbr: (old && old.abbr) || spec.abbr || best.abbr || '',
      };
      out[no] = normalized;
    }
    report.hit++;
    if (!old) { report.gained++; gained.push({ no, now: out[no] }); }
    else if (best.from !== old.from || (best.to || '') !== (old.to || '') || best.plate !== old.plate || best.zhid !== old.zhid) {
      report.changed++;
      changed.push({ no, old, now: out[no] });
    }
  } else {
    report.miss++;
    if (reject) report.rejected++;
    if (old) {
      report.droppedRetired++;
      dropped.push({ no, old, reject });
    }
  }
}
/* 旧库里有、缓存里没有的号（早期手工加过、或抓取前就存在）——保留，不在本次重建范围 */
let untouched = 0;
for (const [no, v] of Object.entries(cur)) {
  if (out[no] !== undefined) continue;
  if (!v) continue;
  out[no] = v;
  untouched++;
}

console.log(`缓存车号 ${report.total} · 命中 ${report.hit} · 未命中 ${report.miss}（其中明确拒收 ${report.rejected}）`);
console.log(`保留手工补录 ${report.keptManual} · 原始页缺失跳过 ${report.noRaw} · 缓存无记录沿用旧值 ${untouched}`);
console.log(`失效剔除 ${report.droppedRetired} · 字段变化 ${report.changed} · 新增命中 ${report.gained}`);
console.log(`新库 ${Object.keys(out).length} 条（旧库 ${Object.keys(cur).length} 条，含空值 ${Object.values(cur).filter((x) => !x).length}）`);

const dumpOne = (o) => o ? `${o.body || '?'} / ${o.chassis || '-'} · plate=${o.plate || '-'} · ${o.from || '?'}~${o.to || '在役'}` : '(空)';
if (gained.length) {
  console.log('\n--- 新增命中（前 15）---');
  for (const x of gained.slice(0, 15)) console.log(`  ${x.no.padEnd(8)} ${dumpOne(x.now)}`);
}
if (changed.length) {
  console.log('\n--- 字段变化（前 15）---');
  for (const x of changed.slice(0, 15)) console.log(`  ${x.no.padEnd(8)} 旧 ${dumpOne(x.old)}\n             新 ${dumpOne(x.now)}`);
}
if (dropped.length) {
  console.log('\n--- 失效剔除（前 15）---');
  for (const x of dropped.slice(0, 15)) console.log(`  ${x.no.padEnd(8)} 旧 ${dumpOne(x.old)}  ← ${x.reject || '未命中'}`);
}

if (DRY) {
  console.log('\n--dry：未写文件');
} else {
  const bak = P('data', `zone01-fleet.backup-2026-11-11-before-rebuild.json`);
  if (!fs.existsSync(bak)) fs.copyFileSync(P('data', 'zone01-fleet.json'), bak);
  fs.writeFileSync(P('data', 'zone01-fleet.json'), JSON.stringify(out, null, 1));
  fs.writeFileSync(P('data', '_rebuild-report-2026-11-11.json'), JSON.stringify({ at: new Date().toISOString(), report, dropped, changed, gained }, null, 1));
  console.log(`\n已写回 data/zone01-fleet.json（备份 ${path.basename(bak)}）`);
}
