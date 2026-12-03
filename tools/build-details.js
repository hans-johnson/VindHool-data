'use strict';
/**
 * 抓 busphoto / transphoto 车辆页里的「底盘 / 年份 / 状态」三栏。
 *
 * 规则（与需求一致）：
 *   - 两家都抓：同一个车号在 busphoto 与 transphoto 都有车辆页时，逐页解析；
 *   - 按车号归并：同一个车号优先用「有底盘」的那条记录（并记录底盘来自哪家）；
 *   - 不跨来源猜：如果两条候选的车型名互相不匹配（视为不同车辆），不借用另一条的底盘；
 *   - 哪页都没有 Chassis 字段时，底盘留空，界面显示「未记录」（不回退、不猜）。
 *
 * 原站字段（英文界面）：
 *   Built / Year built          → 年份
 *   Current state / Status      → 状态（原样保留英文）
 *   Chassis / Chassis number    → 底盘（Volvo B8R / MAN RR8 / Scania K280UB 等）
 *   Body / Body builder         → 车身厂（只有底盘为空时才用它作补充）
 *
 * 用法: node tools/build-details.js [--limit 500] [--concurrency 5] [--out <file>]
 * 逐页缓存: data/details-src.json（no → { url: {y,s,c,m} }），重跑只会补缺页。
 * 输出: data/details.json（no → {y,s,c,src,url}）
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');

const ROOT = path.join(__dirname, '..');
const FLEET = path.join(ROOT, 'data', 'fleet.json');
const OUT = path.join(ROOT, 'data', 'details.json');
const PAGE_CACHE = path.join(ROOT, 'data', 'details-src.json');
const args = process.argv.slice(2);
const limit = Number((args[args.indexOf('--limit') + 1] || 0)) || 0;
const concurrency = Number((args[args.indexOf('--concurrency') + 1] || 5)) || 5;
const delay = Number((args[args.indexOf('--delay') + 1] || 80)) || 0;
const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : OUT;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const strip = (s) => String(s || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const fold = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/* 解析车辆页的信息表：<td class="ds nw">标签</td><td class="d">值</td> */
function parseInfoTable(html) {
  const out = {};
  for (const m of html.matchAll(/<td[^>]*class="[^"]*(?:ds|dt)[^"]*"[^>]*>([\s\S]{0,80}?)<\/td><td[^>]*>([\s\S]{0,200}?)<\/td>/g)) {
    const k = strip(m[1]).replace(/:$/, '').toLowerCase();
    const v = strip(m[2]);
    if (k && v) out[k] = v;
  }
  return out;
}

function pick(info) {
  const find = (re) => {
    for (const [k, v] of Object.entries(info)) if (re.test(k)) return v;
    return '';
  };
  const year = (find(/^built|^year|год постройки/) || '').match(/(19|20)\d{2}/);
  return {
    y: year ? year[0] : '',
    s: find(/^current state|^status|состояние/),
    c: find(/^chassis|^onderstel|шасси/),
    b: find(/^body$|^body builder|кузов/),
  };
}

/* 同号不同车：车型名完全不同就不算同一辆，避免把别国同号车的底盘挂过来 */
function sameVehicle(a, b) {
  const x = fold(a), y = fold(b);
  if (!x || !y) return true;
  return x === y || x.includes(y) || y.includes(x);
}

(async () => {
  const fleet = JSON.parse(fs.readFileSync(FLEET, 'utf8'));
  const old = fs.existsSync(outFile) ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : {};
  const cache = fs.existsSync(PAGE_CACHE) ? JSON.parse(fs.readFileSync(PAGE_CACHE, 'utf8')) : {};
  const pages = cache.pages || cache;      // 兼容旧格式
  const t0 = Date.now();

  // 旧 details 里的 busphoto 记录来自正确页面：直接种进逐页缓存，避免重抓 4800 页
  for (const [no, arr] of Object.entries(fleet.vehicles)) {
    const v = arr[0] || {};
    if (v.site !== 'busphoto' || !v.url) continue;
    const d = old[no];
    if (!d || pages[no] && pages[no][v.url]) continue;
    (pages[no] = pages[no] || {})[v.url] = { y: d.y || '', s: d.s || '', c: d.c || '', m: v.model || '' };
  }

  // 需要抓的页：每个车号按候选顺序，直到拿到底盘为止
  const jobs = [];
  for (const [no, arr] of Object.entries(fleet.vehicles)) {
    const cands = arr.filter((v) => v && v.url).slice(0, 3);
    const primary = cands[0] || {};
    const got = cands.map((v) => (pages[no] && pages[no][v.url]) || null);
    const hasC = got.some((e) => e && e.c);
    if (hasC) continue;
    // 主记录已抓过但没有底盘 → 若另一家有底盘候选页，补抓（车型必须对得上）
    for (const v of cands) {
      const url = v.url.split('#')[0];
      if (pages[no] && pages[no][url]) continue;
      if (v !== primary && !sameVehicle(primary.model, v.model)) continue;
      jobs.push({ no, url, site: v.site, model: v.model });
    }
  }
  const todo = limit ? jobs.slice(0, limit) : jobs;
  console.log(`待抓 ${todo.length} 页（共 ${Object.keys(fleet.vehicles).length} 个车号），并发 ${concurrency}`);

  let i = 0, ok = 0, fail = 0;
  const flush = () => {
    try { fs.writeFileSync(PAGE_CACHE, JSON.stringify({ builtAt: new Date().toISOString(), pages })); }
    catch (e) { console.log('写出失败', e.code); }
  };
  const worker = async () => {
    while (i < todo.length) {
      const job = todo[i++];
      let url = job.url;
      if (/transphoto\.org/.test(url)) url += (url.includes('?') ? '&' : '?') + 'lang=en';
      let html = null;
      for (let t = 0; t < 2 && !html; t++) {
        try {
          const r = await getText(url, { timeout: 20000 });
          if (r.status === 200 && r.text.length > 3000) html = r.text;
          else if (r.status === 429 || r.status === 403) await sleep(8000);
          else break;
        } catch { await sleep(600); }
      }
      if (!html) fail++;
      else {
        const p = pick(parseInfoTable(html));
        (pages[job.no] = pages[job.no] || {})[job.url] = { y: p.y, s: p.s, c: p.c || p.b || '', m: job.model || '' };
        ok++;
        if (ok % 150 === 0) { flush(); console.log(`  ${ok + fail}/${todo.length} ok ${ok} fail ${fail} ${((Date.now() - t0) / 1000).toFixed(0)}s`); }
      }
      if (delay) await sleep(delay);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  flush();

  // 归并：同一车号优先用有底盘的候选页；记录底盘来源
  const out = {};
  let fromAlt = 0;
  for (const [no, arr] of Object.entries(fleet.vehicles)) {
    const cands = arr.filter((v) => v && v.url).slice(0, 3);
    const primary = cands[0] || {};
    const pp = (pages[no] && pages[no][primary.url]) || {};
    let chosen = pp.c ? { page: pp, cand: primary } : null;
    if (!chosen) {
      for (const c of cands.slice(1)) {
        if (!sameVehicle(primary.model, c.model)) continue;
        const cp = pages[no] && pages[no][c.url];
        if (cp && cp.c) { chosen = { page: cp, cand: c }; fromAlt++; break; }
      }
    }
    const srcPage = chosen ? chosen.page : pp;
    out[no] = {
      y: pp.y || srcPage.y || '',
      s: pp.s || srcPage.s || '',
      c: chosen ? chosen.page.c : '',
      src: chosen ? (chosen.cand.site || '') : (!pp.c ? '' : (primary.site || '')),
      url: chosen ? chosen.cand.url : (pp.c ? primary.url : ''),
    };
  }
  fs.writeFileSync(outFile, JSON.stringify(out));

  const nos = Object.keys(fleet.vehicles);
  const nC = nos.filter((n) => out[n].c).length;
  const bySite = { delijnBusphoto: 0, delijnTransphoto: 0, unknown: 0 };
  for (const n of nos) {
    if (!out[n].c) continue;
    if (out[n].src === 'busphoto') bySite.delijnBusphoto++;
    else if (out[n].src === 'transphoto') bySite.delijnTransphoto++;
    else bySite.unknown++;
  }
  const both = nos.filter((n) => (fleet.vehicles[n] || []).filter((v) => v && v.url).length > 1).length;
  console.log(`完成：成功 ${ok} 失败 ${fail}，累计 ${nos.length} 个车号，有底盘 ${nC}（${(nC / nos.length * 100).toFixed(1)}%）`);
  console.log(`  底盘来源：busphoto ${bySite.delijnBusphoto} · transphoto ${bySite.delijnTransphoto} · 未标注 ${bySite.unknown}；从另一家补齐 ${fromAlt}`);
  console.log(`  同号双站候选 ${both} 个车号；用时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
})();
