'use strict';
/**
 * 补抓：把「zone01 有档案但本地车队库还没收录」的车号补进来。
 *
 * 走的是和主抓取完全相同的判定：编号全等 → 运营商白名单 → 退役闸门 → 同号取最新。
 * 不自己另写一套规则，避免两条链路判定不一致。
 *
 * 与 zone01-fleet.js 的差别只有两点：
 *   1. 输入是给定车号清单（不是全站遍历），只抓这些号；
 *   2. 结果写到独立文件 data/zone01-add.json，由 merge-fleet-add.js 合并入库，
 *      不直接改 zone01-fleet.json（保持「原始抓取」与「合并入库」两步可分离、可回滚）。
 *
 * 用法：
 *   node tools/fetch-add.js --in=data/_gap-new.json --dry     # 先看会抓到什么，不写库
 *   node tools/fetch-add.js --in=data/_gap-new.json           # 抓取并写 data/zone01-add.json
 *   node tools/fetch-add.js --in=data/_gap-new.json --limit=10
 */
const fs = require('fs');
const path = require('path');
const { get } = require('./zone01-fetch.js');
const { parseResults, pickHit, toRecord } = require('./zone01-fleet.js');
const { normModel } = require('./model-name.js');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);
const argOf = (k, d) => {
  const a = args.find((x) => x.startsWith('--' + k + '='));
  return a ? a.slice(k.length + 3) : d;
};
const IN = path.join(ROOT, argOf('in', 'data/_gap-new.json'));
const OUT = path.join(ROOT, argOf('out', 'data/zone01-add.json'));
const DRY = args.includes('--dry');
const LIMIT = Number(argOf('limit', '0')) || 0;
const RATE = 1600;

const RAW_DIR = path.join(ROOT, 'data', 'cache', 'zone01', 'raw');
const CACHE_DIR = path.join(ROOT, 'data', 'cache', 'zone01');
const FLEET = path.join(ROOT, 'data', 'fleet.json');
const BODY_MAP = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'fleet-body-map.json'), 'utf8')).map || {};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rawName = (q) => q.replace(/[^a-z0-9]+/gi, '_').slice(0, 60) + '.html';

/* 运营商白名单：与主抓取同源——De Lijn 集团 + 已在库里出现过的承包商。
   这样「新出现的陌生主体」不会被静默放行，会走 ownerVerdict 的 'new' 分支记下来人工看。 */
function ownerWhitelist() {
  const OTHER = /^(stib|mivb|tec|otw|nmvb|sncv|sncb)\b/i;
  const cur = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'zone01-fleet.json'), 'utf8'));
  const wl = ['De Lijn'];
  for (const v of Object.values(cur)) {
    if (!v || !v.operator) continue;
    const o = String(v.operator).replace(/^\s*\([^)]*\)\s*:?\s*/, '').trim();
    if (!o || OTHER.test(o)) continue;
    if (!wl.includes(o)) wl.push(o);
  }
  return wl;
}

let lastReqAt = 0;
async function throttledGet(url) {
  const wait = RATE - (Date.now() - lastReqAt);
  if (wait > 0) await sleep(wait);
  lastReqAt = Date.now();
  try {
    return await get(url, { referer: 'https://www.zone01.be/hercules' });
  } catch (e) {
    await sleep(3000);
    return await get(url, { referer: 'https://www.zone01.be/hercules' });
  }
}

(async () => {
  const list = JSON.parse(fs.readFileSync(IN, 'utf8'));
  const targets = (Array.isArray(list) ? list : Object.keys(list)).map((x) =>
    typeof x === 'string' ? { no: x } : x
  );
  const wl = ownerWhitelist();
  const fleet = JSON.parse(fs.readFileSync(FLEET, 'utf8')).vehicles || {};

  console.log(`待补 ${targets.length} 台，运营商白名单 ${wl.length} 个，间隔 ${RATE}ms`);
  if (DRY) console.log('（dry-run：照常抓取并写缓存，但不写 data/zone01-add.json）');

  const out = {};
  const stat = { hit: 0, miss: 0, rejected: 0, tramSkipped: 0 };
  const misses = [];
  let i = 0;

  for (const t of targets) {
    if (LIMIT && stat.hit + stat.miss >= LIMIT) break;
    i++;
    const no = String(t.no || t).trim();
    if (!no) continue;

    const tag = `[${i}/${targets.length}] ${no}`.padEnd(22);

    /* 本地库对这个号有记录时的上下文：车牌、车型、是否电车。新车一般都没有，但号被回收的会有。 */
    const loc = fleet[no] || [];
    const plates = [...new Set(loc.map((x) => x.plate).filter(Boolean))];
    const model = (loc[0] || {}).model || '';
    const tram = loc.some(
      (x) => /tram/i.test(String(x.depot || '')) || /(urbos|hermelijn|albatros|pcc|cgta|flexity|t2000|bombardier|siemens)/i.test(String(x.model || ''))
    );
    const ctx = { ownerWhitelist: wl, localIsTram: tram, localPlates: plates };

    const asQ = async (q) => {
      const r = await throttledGet('https://www.zone01.be/hercules/resultaten?q=' + encodeURIComponent(q));
      fs.writeFileSync(path.join(RAW_DIR, rawName(q)), r.text);
      return parseResults(r.text);
    };

    /* 与主抓取同一套多轮策略：直接搜号 → 加运营商限定（对付 too-many）→ 按车牌。
       3-4 位车号在 zone01 是模糊搜索，经常一次返回上百条被拒，必须收敛查询。 */
    const attempts = [];
    let res = null;
    let verdict = { pick: null, reject: '', newOps: [] };
    let hitQ = no;
    try {
      for (const q of [no, no + ' De Lijn', ...plates.slice(0, 2)]) {
        res = await asQ(q);
        attempts.push({ q, count: res.count, tooMany: res.tooMany });
        verdict = pickHit(res, no, plates[0], model, ctx);
        hitQ = q;
        if (verdict.pick) break;
      }
    } catch (e) {
      stat.miss++;
      misses.push({ no, why: '抓取失败：' + e.message });
      console.log(tag + '抓取失败 ' + e.message);
      continue;
    }

    const entry = {
      no,
      q: hitQ,
      count: res ? res.count : 0,
      ok: !!verdict.pick,
      reject: verdict.reject || '',
      result: verdict.pick ? toRecord(verdict.pick) : null,
      newOps: verdict.newOps || [],
      attempts,
      at: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(CACHE_DIR, no + '.json'), JSON.stringify(entry, null, 1));

    if (verdict.pick) {
      const rec = entry.result;
      const spec = normModel(rec.body, rec.chassis);
      const mapped = BODY_MAP[rec.body.trim()];
      out[no] = rec;
      stat.hit++;
      const show = spec ? spec.body + ' / ' + spec.abbr : mapped ? mapped[0] + ' / ' + mapped[1] : '';
      console.log(
        tag + '✓ ' + rec.body.padEnd(24) + (rec.plate || '无牌').padEnd(11) +
        String(rec.operator).padEnd(12) + rec.from + (show ? '  → ' + show : '  → (新车型，待归一见报告)')
      );
    } else {
      stat.miss++;
      if (verdict.reject) stat.rejected++;
      misses.push({ no, why: verdict.reject || '未命中（搜索无结果）' });
      console.log(tag + '× ' + (verdict.reject || '未命中'));
    }
  }

  console.log('');
  console.log(`命中 ${stat.hit} · 未命中 ${stat.miss}（其中带拒因 ${stat.rejected}）`);
  const why = {};
  for (const m of misses) {
    const k = m.why.replace(/（[^）]*）/g, '').slice(0, 24);
    why[k] = (why[k] || 0) + 1;
  }
  for (const [k, v] of Object.entries(why).sort((a, b) => b[1] - a[1])) console.log(`  ${String(v).padStart(3)}  ${k}`);

  if (!DRY) {
    fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
    fs.writeFileSync(
      path.join(ROOT, 'data', '_fetch-add-report.json'),
      JSON.stringify({ at: new Date().toISOString(), stat, misses }, null, 1)
    );
    console.log(`写 ${path.relative(ROOT, OUT)}：${Object.keys(out).length} 条`);
  }
})();
