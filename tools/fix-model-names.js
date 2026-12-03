'use strict';
/**
 * 一次性修复 zone01-fleet.json 里的车型名与简称
 *
 * 两类问题：
 *   1. MAN Lion's City 归一错误：旧逻辑把底盘代号当车型（MAN Lion's City 12E → MAN NLC NL326），
 *      真型号丢了；且 LC / NLC 两代不分。这里从抓取缓存里取回 zone01 原始 body/chassis 重算。
 *   2. Bombardier Flexity 2 简称应为 BBD（库里既有记录本来就写 BBD Flexity 2，新补的 26 条写错了）。
 *
 * 用法：node tools/fix-model-names.js [--dry-run]
 */
const fs = require('fs');
const path = require('path');
const { normModel } = require('./model-name.js');

const ROOT = path.join(__dirname, '..');
const FLEET = path.join(ROOT, 'data', 'zone01-fleet.json');
const CACHE = path.join(ROOT, 'data', 'cache', 'zone01');
const DRY = process.argv.includes('--dry-run');

const db = JSON.parse(fs.readFileSync(FLEET, 'utf8'));
const changes = [];
let cacheMiss = 0;

for (const [no, v] of Object.entries(db)) {
  if (!v || !v.body) continue;

  const isManBroken = /^MAN (NLC|LC)/.test(v.body) && (/^(MAN )?(NLC|LC)\b/.test(v.body));
  const isTram = /^(sand|SIEMENS|Siemens|Bombardier|BBD|BN PCC|PCC)/i.test(v.body);

  if (!isManBroken && !isTram) continue;

  /* 能从缓存拿到 zone01 原值的，用原值重算；拿不到就用库里的值（含 chassis） */
  let rawBody = v.body;
  let rawChassis = v.chassis || '';
  const cp = path.join(CACHE, no + '.json');
  if (fs.existsSync(cp)) {
    try {
      const c = JSON.parse(fs.readFileSync(cp, 'utf8'));
      if (c && c.result && c.result.body) {
        rawBody = c.result.body;
        rawChassis = c.result.chassis || '';
      }
    } catch (e) { cacheMiss++; }
  }

  const r = normModel(rawBody, rawChassis);
  if (!r) { cacheMiss++; continue; }
  if (r.body === v.body && r.abbr === (v.abbr || '')) continue;

  changes.push({ no, from: v.body, fromAbbr: v.abbr || '', to: r.body, toAbbr: r.abbr });
  if (!DRY) {
    db[no].body = r.body;
    db[no].abbr = r.abbr;
    /* chassis 只保留车型代号，去掉被误当车型的品牌长串 */
    if (rawChassis && rawChassis !== v.chassis) db[no].chassis = rawChassis;
  }
}

const agg = new Map();
for (const c of changes) {
  const k = `${c.from} / ${c.fromAbbr}  →  ${c.to} / ${c.toAbbr}`;
  agg.set(k, (agg.get(k) || 0) + 1);
}
console.log(`改动 ${changes.length} 条（缓存缺失/无法判定 ${cacheMiss} 条）${DRY ? '  [dry-run]' : ''}`);
for (const [k, n] of [...agg.entries()].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(n).padStart(4)} | ${k}`);
}

if (!DRY) {
  fs.writeFileSync(FLEET, JSON.stringify(db));
  console.log('已写回 data/zone01-fleet.json');
}
