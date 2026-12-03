'use strict';
/**
 * transphoto.org 老车近照核验（De Lijn 清单 grid=112）
 *
 * 用途：对「实时数据里有、zone01 缓存缺失」的老车，用 transphoto 的照片日期
 *      判断是否仍在役——有近年照片说明没退役，可作为补录证据。
 *
 * 和 fotobus-by-plate.js 的关系：fotobus(msk.ru) 只覆盖 96/300，transphoto
 * 的比利时 De Lijn 清单更全，且照片更新到 2026 年。两站交叉取并集。
 *
 * 用法：
 *   node tools/transphoto-old-check.js --in=data/_old300.json --out=data/_old-transphoto-check.json
 *   node tools/transphoto-old-check.js --no-vehicles   # 只抓清单、不抓车辆页
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');
const { parseRows } = require('../lib/fleet');

const ROOT = path.join(__dirname, '..');
const CACHE = path.join(ROOT, 'data', 'cache', 'transphoto');
const args = process.argv.slice(2);
const argOf = (k, d) => {
  const a = args.find((x) => x.startsWith('--' + k + '='));
  return a ? a.slice(k.length + 3) : d;
};
const IN = path.join(ROOT, argOf('in', 'data/_old300.json'));
const OUT = path.join(ROOT, argOf('out', 'data/_old-transphoto-check.json'));
const NO_VEH = args.includes('--no-vehicles');
const RATE = 3000;
const BASE = 'https://transphoto.org/list.php?grid=112';

const RU_MONTH = { января: 1, февраля: 2, марта: 3, апреля: 4, мая: 5, июня: 6, июля: 7, августа: 8, сентября: 9, октября: 10, ноября: 11, декабря: 12 };
const EN_MONTH = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const strip = (s) => String(s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const normPlate = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const pad = (n) => String(n).padStart(2, '0');

function parseDate(s) {
  const t = String(s || '');
  let m = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(t);
  if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  m = /(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+(\d{4})/i.exec(t);
  if (m) return `${m[3]}-${pad(RU_MONTH[m[2].toLowerCase()])}-${pad(m[1])}`;
  m = /(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{4})/i.exec(t);
  if (m) return `${m[3]}-${pad(EN_MONTH[m[2].toLowerCase()])}-${pad(m[1])}`;
  return '';
}

/** 车辆页：取所有 <p class="sm"><b>日期</b> 里最晚的一个 */
function latestPhotoDate(html) {
  const dates = [];
  for (const m of (html || '').matchAll(/<p class="sm"[^>]*>\s*<b>([\s\S]*?)<\/b>/g)) {
    const d = parseDate(strip(m[1]));
    if (d) dates.push(d);
  }
  return dates.sort().pop() || '';
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastReqAt = 0;
let reqCount = 0;
async function fetchText(url, cacheFile) {
  if (cacheFile && fs.existsSync(cacheFile)) {
    try { return JSON.parse(fs.readFileSync(cacheFile, 'utf8')).text; } catch (e) { /* 重新抓 */ }
  }
  const wait = RATE - (Date.now() - lastReqAt);
  if (wait > 0) await sleep(wait);
  lastReqAt = Date.now();
  reqCount++;
  let r;
  try {
    r = await getText(url, { timeout: 60000 });
  } catch (e) {
    await sleep(4000);
    r = await getText(url, { timeout: 60000 });
  }
  if (r.status === 200 && cacheFile) {
    try { fs.writeFileSync(cacheFile, JSON.stringify({ url, at: new Date().toISOString(), text: r.text })); } catch (e) { /* 忽略 */ }
  }
  return r.status === 200 ? r.text : '';
}

(async () => {
  fs.mkdirSync(CACHE, { recursive: true });
  const targets = JSON.parse(fs.readFileSync(IN, 'utf8'));
  const byPlate = new Map();
  for (const [no, v] of Object.entries(targets)) if (v && v.plate) byPlate.set(normPlate(v.plate), { no, ...v });

  console.log(`transphoto：抓 De Lijn 清单（grid=112），目标 ${byPlate.size} 个车牌`);
  const all = [];
  let st = 0;
  for (let page = 0; page < 40; page++) {
    const url = st ? `${BASE}&st=${st}` : BASE;
    const html = await fetchText(url, path.join(CACHE, `grid112_${st}.json`));
    const rows = parseRows(html, 'transphoto');
    all.push(...rows);
    const nexts = [...html.matchAll(/[?&](?:amp;)?st=(\d+)/g)].map((m) => Number(m[1])).filter((n) => n > st);
    const next = nexts.length ? Math.min(...nexts) : 0;
    console.log(`  st=${st}: ${rows.length} 行，累计 ${all.length}`);
    if (!rows.length || !next) break;
    st = next;
  }

  const matched = [];
  for (const r of all) {
    const key = normPlate(r.plate);
    const t = byPlate.get(key);
    if (!t) continue;
    matched.push({ ...t, tpNo: r.no, tpUrl: r.url, tpModel: r.model, tpFacility: r.facility, tpRemarks: r.remarks, tpNoPhoto: !!r.noPhoto });
  }
  console.log(`清单 ${all.length} 行；车牌命中 ${matched.length} 台，其中有照片 ${matched.filter((r) => !r.tpNoPhoto).length} 台`);

  let vehDone = 0;
  for (const r of matched) {
    if (r.tpNoPhoto || NO_VEH) { r.photoDate = ''; continue; }
    const id = (/\/vehicle\/(\d+)/.exec(r.tpUrl) || [])[1];
    if (!id) continue;
    const html = await fetchText(`https://transphoto.org/vehicle/${id}/`, path.join(CACHE, `v_${id}.json`));
    r.photoDate = latestPhotoDate(html);
    vehDone++;
    if (vehDone % 10 === 0) console.log(`  … 车辆页 ${vehDone} 台`);
  }

  fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), rows: all.length, requests: reqCount, matched }, null, 1));
  const recent = matched.filter((r) => Number((r.photoDate || '').slice(0, 4)) >= 2020);
  console.log(`\n完成：命中 ${matched.length}，有近照(>=2020) ${recent.length}，车辆页请求 ${vehDone}，总请求 ${reqCount}`);
  for (const r of recent.sort((a, b) => (b.photoDate || '').localeCompare(a.photoDate || ''))) {
    console.log(`  ${r.no} ${r.plate} ${r.photoDate} ${r.tpModel} ${r.tpUrl}`);
  }
  console.log('输出：', path.relative(ROOT, OUT));
})().catch((e) => { console.error(e); process.exit(1); });
