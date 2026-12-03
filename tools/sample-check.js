'use strict';
/**
 * 独立抽样核对
 *
 * 和 verify-fleet.js 的区别：那边用 parseResults 重新解析（与抓取共用同一套代码，
 * 解析器若有系统性偏差，校验会跟着一起错）。这里**不调用任何解析函数**，
 * 直接在原始 HTML 里定位 zhid 附近那一段，用最朴素的正则取车号/车牌/车主，
 * 与最终内联数据比对。目的：验证「校验本身可信」。
 *
 * 用法：node tools/sample-check.js [条数]
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const N = Number(process.argv[2] || 20);
const fc = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', '_fleet-compact.json'), 'utf8'));
const RAW = path.join(ROOT, 'data', 'cache', 'zone01', 'raw');
const files = fs.readdirSync(RAW).filter((f) => f.endsWith('.html') && !f.startsWith('_detail'));

/* zhid → 该车的所有历史段。一台车经常挂过好几个号（换号、转手、跨国转入），
   核对时必须挑「车号与库里一致的那一段」，否则拿 30 年前的旧号旧牌来比，只会得出假不符。 */
const SEG_RE = /href="bus\/([A-Za-z0-9]+)"[^>]*>([\s\S]{0,4000}?)<\/table>/g;
const strip0 = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
/* 一段里 class="busnr" 会出现两次：带 <img> logo 的是集团/车队编号（opNo），
   纯文本的才是车辆编号。抓取器要靠这个区分，核对时也一样，否则拿 550713 去比 13 必然是假不符。 */
const busnrOf = (seg) => {
  for (const m of String(seg || '').matchAll(/class="busnr"[^>]*>([\s\S]*?)<\/span>/g)) {
    if (/<img/i.test(m[1])) continue;
    const t = strip0(m[1]);
    if (t) return t;
  }
  return '';
};
/* 一张明细表里可能排着好几段历史（换号、转手、跨国转入），每段都以
   <span class="dates"> 开头；整表当一段处理就只能看到最老的那段，会得出大量假不符。
   拆成每段一条，才能按「车号 + 车牌 + 车主」逐段比对。 */
const splitSegs = (html) => {
  const parts = String(html || '').split('<span class="dates">').slice(1);
  if (!parts.length) return [{ html: String(html || ''), busnr: busnrOf(html) }];
  return parts.map((p) => ({ html: p, busnr: busnrOf(p) }));
};
const segs = new Map();
for (const f of files) {
  const html = fs.readFileSync(path.join(RAW, f), 'utf8');
  SEG_RE.lastIndex = 0;
  let m;
  while ((m = SEG_RE.exec(html))) {
    if (!segs.has(m[1])) segs.set(m[1], []);
    segs.get(m[1]).push(...splitSegs(m[2]));
  }
}
/* 抽样范围限定「在库且来自 zone01 档案」的记录，命中率才是 100% */
const cands = Object.entries(fc)
  .filter(([, r]) => /zone01\.be\/hercules\/bus\//.test(String(r[2] || '')))
  .map(([no, r]) => ({ no, zhid: String(r[2]).split('/').pop(), rec: r }));
const step = Math.max(1, Math.floor(cands.length / N));
const pick = [];
for (let i = 0; i < cands.length && pick.length < N; i += step) pick.push(cands[i]);

const rawName = (q) => String(q).replace(/[^a-z0-9]+/gi, '_').slice(0, 60) + '.html';
const readRaw = (q) => {
  try { return fs.readFileSync(path.join(RAW, rawName(q)), 'utf8'); } catch (e) { return ''; }
};
const segsOf = (zhid, html) => {
  const out = [];
  const re = /href="bus\/([A-Za-z0-9]+)"[^>]*>([\s\S]{0,4000}?)<\/table>/g;
  let m;
  while ((m = re.exec(html))) if (m[1] === zhid) out.push(...splitSegs(m[2]));
  return out;
};

const strip = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
let ok = 0;
const bad = [];
let skip = 0;
for (const { no, zhid, rec } of pick) {
  /* 只在这个车号自己的查询页（以及它的车牌查询页）里找，等价于抓取当时的视野 */
  const pages = [readRaw(no), readRaw(rec[1])].filter(Boolean);
  if (!pages.length) { skip++; continue; }
  let all = [];
  for (const h of pages) all = all.concat(segsOf(zhid, h));
  if (!all.length) { skip++; continue; }
  const recPlate = String(rec[1] || '').trim();
  const recOwner = String(rec[11] || '').trim();
  /* 判据不是「猜哪段是当前段」，而是「库里这组 (车号, 车牌, 车主) 在原始档案里有没有出处」。
     一台车换过号、换过牌、被转过手，档案里就有多段；只要存在一段与库里完全对得上，
     说明这条记录不是编的。对不上才是真问题。 */
  const match = all.find((x) => {
    if (x.busnr !== no) return false;
    const s = x.html;
    const plate = strip((/class="kenteken"[^>]*>([\s\S]*?)<\/span>/.exec(s) || [])[1]);
    const owner = strip((/class="owners"[^>]*>([\s\S]*?)<\/span>/.exec(s) || [])[1]);
    const plateOk = !recPlate || !plate || recPlate.toUpperCase() === plate.toUpperCase();
    const ownerOk = !recOwner || !owner
      || owner.toLowerCase() === recOwner.toLowerCase()
      || owner.toLowerCase().includes(recOwner.toLowerCase());
    return plateOk && ownerOk;
  });
  if (match) { ok++; continue; }
  /* 没对上：把最接近的一段打出来，方便看是号错、牌错还是车主错 */
  const near = all[all.length - 1];
  const s = near.html;
  bad.push({
    no, zhid,
    rawNo: busnrOf(s),
    rawPlate: strip((/class="kenteken"[^>]*>([\s\S]*?)<\/span>/.exec(s) || [])[1]),
    dbPlate: recPlate,
    rawOwner: strip((/class="owners"[^>]*>([\s\S]*?)<\/span>/.exec(s) || [])[1]),
    dbOwner: recOwner,
    model: rec[0],
  });
}
console.log(`索引 ${segs.size} 台 · 抽样 ${pick.length} 条 · 通过 ${ok} · 不符 ${bad.length} · 跳过 ${skip}`);
if (bad.length) {
  console.log('\n不符明细：');
  for (const x of bad) {
    console.log(`  ${x.no} ${x.zhid}  号 原始=${x.rawNo || '空'} 车牌 原始=${x.rawPlate || '空'} 库=${x.dbPlate || '空'}  车主 原始=${x.rawOwner} 库=${x.dbOwner}  车型=${x.model}`);
  }
}
process.exit(bad.length ? 1 : 0);
