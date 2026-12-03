#!/usr/bin/env node
/* 抓有轨电车的建造年份（transphoto 车辆页里的「Построен: MM.YYYY」）。
   zone01 车队库只覆盖巴士，电车没有年份；transphoto 页面上每辆车都有建造年月。
   输出 data/tram-years.json：{ 车号: "2001" }，构建期由 build-web.js 内联成 window.TRAM_YEARS，
   页面 fYear() 在没有 zone01 年份时回落到它。

   用法：
     node tools/fetch-tram-years.mjs              # 只补还没有年份的车（默认只抓电车，公交年份 zone01 已有）
     node tools/fetch-tram-years.mjs --tram       # 同上（显式写法）
     node tools/fetch-tram-years.mjs --all        # 全部重抓
     node tools/fetch-tram-years.mjs --every      # 电车 + 公交都抓（老行为）
     node tools/fetch-tram-years.mjs --limit=50   # 先试 50 辆
     node tools/fetch-tram-years.mjs --conc=6     # 并发数（默认 4，太高会被 429）
   断点续跑：结果随时写盘，中断后重跑会跳过已有条目。 */
import fs from 'fs';
import path from 'path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const FLEET = path.join(ROOT, 'data', 'fleet.json');
const MODELS = path.join(ROOT, 'data', 'model-modes.json');
const OUT = path.join(ROOT, 'data', 'tram-years.json');

const args = process.argv.slice(2);
const ALL = args.includes('--all');
const EVERY = args.includes('--every');
const numArg = (name, dv) => {
  const a = args.find((x) => x.startsWith('--' + name + '='));
  return a ? +a.split('=')[1] : dv;
};
const LIMIT = numArg('limit', 0);
const CONC = Math.max(1, numArg('conc', 4));
const GAP = numArg('gap', 140);

const fleet = JSON.parse(fs.readFileSync(FLEET, 'utf8'));
const out = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : {};

/* 电车判定：车型表标 tram，或车场名里带 tram/museum（老车常没有车型） */
const modes = fs.existsSync(MODELS) ? JSON.parse(fs.readFileSync(MODELS, 'utf8')) : {};
const modeLc = {};
for (const [k, v] of Object.entries(modes)) modeLc[k.toLowerCase()] = v;
const isTramEntry = (e) => {
  const mk = modeLc[String(e.model || '').toLowerCase()];
  if (mk === 'tram') return true;
  if (mk === 'bus') return false;
  return /tram|museum/i.test(String(e.depot || ''));
};

/* 车号 → transphoto 车辆页 URL（同一辆车可能有多条记录，取第一条带 vehicle/ 的） */
const jobs = [];
const seen = new Set();
for (const [no, arr] of Object.entries(fleet.vehicles || {})) {
  for (const e of arr || []) {
    if (!e || e.site !== 'transphoto') continue;
    const m = /transphoto\.org\/vehicle\/(\d+)/.exec(String(e.url || ''));
    if (!m) continue;
    if (seen.has(no)) continue;
    seen.add(no);
    if (!EVERY && !isTramEntry(e)) continue;
    if (!ALL && out[no]) continue;
    jobs.push({ no, vid: m[1] });
    break;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36';

function parseYear(html) {
  // <td class="ds nw">Построен:</td><td class="d"><b>04.2001</b></td>
  let m = /Построен:<\/td>\s*<td[^>]*>\s*<b>([^<]{3,20})<\/b>/.exec(html);
  if (!m) m = /Построен:<\/td>\s*<td[^>]*>([^<]{3,20})</.exec(html);
  if (!m) return '';
  const t = m[1].trim();
  const y4 = /(1[89]\d{2}|20\d{2})/.exec(t);
  return y4 ? y4[1] : '';
}

async function fetchOne(job, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 20000);
      const r = await fetch(`https://transphoto.org/vehicle/${job.vid}/`, {
        headers: { 'User-Agent': UA, 'Accept-Language': 'ru,en;q=0.8' }, signal: ctl.signal,
      });
      clearTimeout(timer);
      if (r.status === 429) { await sleep(4000 * (i + 1)); continue; }
      if (!r.ok) return '';
      const html = await r.text();
      return parseYear(html);
    } catch {
      await sleep(1200 * (i + 1));
    }
  }
  return '';
}

let done = 0, got = 0, fail = 0;
const todo = LIMIT ? jobs.slice(0, LIMIT) : jobs;
const save = () => fs.writeFileSync(OUT, JSON.stringify(out, null, 0));
console.log(`待抓 ${todo.length} 辆（已有 ${Object.keys(out).length} 条 · 并发 ${CONC}）`);
const t0 = Date.now();

let cursor = 0;
async function worker() {
  for (;;) {
    const job = todo[cursor++];
    if (!job) return;
    const y = await fetchOne(job);
    done++;
    if (y) { out[job.no] = y; got++; } else fail++;
    if (done % 25 === 0) {
      save();
      const el = ((Date.now() - t0) / 1000).toFixed(0);
      const rate = (done / Math.max(1, el)).toFixed(2);
      console.log(`进度 ${done}/${todo.length} · 命中 ${got} · 失败 ${fail} · ${rate} 辆/秒 · 剩 ${Math.round((todo.length - done) / Math.max(0.01, rate))} 秒`);
    }
    await sleep(GAP);
  }
}
await Promise.all(Array.from({ length: Math.min(CONC, todo.length || 1) }, worker));
save();
console.log(`完成：命中 ${got}，失败 ${fail}，累计 ${Object.keys(out).length} 条 → ${OUT}`);
