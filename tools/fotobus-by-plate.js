'use strict';
/**
 * 车牌 → fotobus 照片（fotobus.msk.ru）
 *
 * fotobus 的站内搜索需要登录，因此改走公开的「比利时全量车辆清单」：
 *   https://fotobus.msk.ru/list.php?cid=146  （每页 500 行，含车号、车牌、车型、企业、备注）
 *   loid=2033 只是 De Lijn 当前在册车辆（1742 行，缺很多老车/承包商车），不用。
 * 清单行内链接带 class="nf" 表示该车没有照片；有照片的再抓 /vehicle/<id>/ 解析照片页与拍摄日期。
 * 只拿本车队车牌去匹配，不整站镜像。
 *
 * 约束：单并发、请求间隔 ≥1.5s、逐页/逐车落盘缓存（data/cache/fotobus/）。
 *
 * 用法：
 *   node tools/fotobus-by-plate.js --in=data/zone01-fleet.sample.json --out=data/fotobus-by-plate.sample.json
 *   node tools/fotobus-by-plate.js --in=data/zone01-fleet.json --out=data/fotobus-by-plate.json
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');

const ROOT = path.join(__dirname, '..');
const CACHE_DIR = path.join(ROOT, 'data', 'cache', 'fotobus');
const LIST_BASE = 'https://fotobus.msk.ru/list.php?cid=146';
const RATE = 1500;

const args = process.argv.slice(2);
const force = args.includes('--force');
const inIdx = args.findIndex((a) => a.startsWith('--in='));
const outIdx = args.findIndex((a) => a.startsWith('--out='));
const onlyIdx = args.indexOf('--only');
const ONLY = onlyIdx >= 0 ? args[onlyIdx + 1].split(',').map((s) => s.trim()) : null;
const IN_FILE = inIdx >= 0 ? args[inIdx].slice(5) : path.join(ROOT, 'data', 'zone01-fleet.json');
const OUT_FILE = outIdx >= 0 ? args[outIdx].slice(6) : path.join(ROOT, 'data', 'fotobus-by-plate.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastReqAt = 0;
let reqCount = 0;
async function fetchText(url, cacheFile) {
  if (!force && cacheFile) {
    try { return JSON.parse(fs.readFileSync(cacheFile, 'utf8')).text; } catch (e) { /* 未缓存 */ }
  }
  const wait = RATE - (Date.now() - lastReqAt);
  if (wait > 0) await sleep(wait);
  lastReqAt = Date.now();
  reqCount++;
  let r;
  try {
    r = await getText(url, { timeout: 30000 });
  } catch (e) {
    await sleep(2500);
    r = await getText(url, { timeout: 30000 });
  }
  if (r.status === 200 && cacheFile) {
    try { fs.writeFileSync(cacheFile, JSON.stringify({ url, at: new Date().toISOString(), text: r.text })); } catch (e) { /* 忽略 */ }
  }
  return r.status === 200 ? r.text : '';
}

const RU_MONTH = { 'января': 1, 'февраля': 2, 'марта': 3, 'апреля': 4, 'мая': 5, 'июня': 6, 'июля': 7, 'августа': 8, 'сентября': 9, 'октября': 10, 'ноября': 11, 'декабря': 12 };
const EN_MONTH = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const pad = (n) => String(n).padStart(2, '0');
function parseDate(s) {
  const t = String(s || '');
  let m = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(t);
  if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  m = /(\d{1,2})\s+(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+(\d{4})/.exec(t);
  if (m) return `${m[3]}-${pad(RU_MONTH[m[2]])}-${pad(m[1])}`;
  m = /(\d{1,2})\s+(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{4})/i.exec(t);
  if (m) return `${m[3]}-${pad(EN_MONTH[m[2].toLowerCase()])}-${pad(m[1])}`;
  return '';
}

const stripTags = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
const normPlate = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** 解析比利时总表的一页（列顺序：n, g, cs(model), cs(chassis), rm, rs, rs, cs(operator), ds(note)） */
function parseList(html) {
  const rows = [];
  for (const b of (html || '').split('<tr class="s').slice(1)) {
    const cells = [...b.matchAll(/<td class="([^"]*)">([\s\S]*?)<\/td>/g)];
    if (!cells.length) continue;
    const byClass = (cls) => cells.filter((c) => c[1].split(/\s+/).includes(cls)).map((c) => c[2]);
    const nCell = (byClass('n')[0] || '');
    const gCell = (byClass('g')[0] || '');
    const id = (/\/vehicle\/(\d+)\//.exec(b) || [])[1] || '';
    if (!id) continue;
    const cs = byClass('cs');
    rows.push({
      id,
      no: stripTags(nCell),
      plate: stripTags(gCell),
      hasPhoto: !/class="nf"/.test(nCell + gCell),
      model: stripTags(cs[0] || ''),
      chassis: stripTags(cs[1] || ''),
      operator: stripTags(cs[2] || ''),
      note: stripTags((byClass('ds')[0] || '')),
    });
  }
  return rows;
}

/** 车辆页 → 照片 [{pg, d, u}]（pb_photo 块 + 俄语/俄制日期） */
function parsePhotos(html) {
  const out = [];
  for (const block of (html || '').split('class="pb_photo"').slice(1)) {
    const pg = (/<a href="(\/photo\/\d+)/.exec(block) || [])[1];
    const src = (/data-src="([^"]+)"/.exec(block) || [])[1] || '';
    const d = (/<p class="sm">[\s\S]{0,220}?<b>([\s\S]*?)<\/b>/.exec(block) || [])[1] || '';
    out.push({
      pg: pg ? 'https://fotobus.msk.ru' + pg : '',
      d: parseDate(stripTags(d)),
      u: src.startsWith('http') ? src : src ? 'https://fotobus.msk.ru' + src : '',
    });
  }
  return out;
}

(async () => {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const db = JSON.parse(fs.readFileSync(IN_FILE, 'utf8'));

  console.log('fotobus：抓取比利时全量车辆清单（只用于车牌匹配）...');
  const all = [];
  let st = 0;
  for (let page = 0; page < 80; page++) {
    const url = st ? `${LIST_BASE}&st=${st}` : LIST_BASE;
    const html = await fetchText(url, path.join(CACHE_DIR, `cid146_${st}.json`));
    const rows = parseList(html);
    all.push(...rows);
    const nexts = [...html.matchAll(/href="\?cid=146&amp;st=(\d+)"/g)].map((m) => Number(m[1])).filter((n) => n > st);
    const next = nexts.length ? Math.min(...nexts) : 0;
    console.log(`  页 st=${st}：本页 ${rows.length} 行，累计 ${all.length}`);
    if (!rows.length || !next) break;
    st = next;
  }

  const byPlate = new Map();
  for (const r of all) if (r.plate) byPlate.set(normPlate(r.plate), r);
  console.log(`  清单 ${all.length} 行；可按车牌索引 ${byPlate.size}`);

  const targets = Object.entries(db)
    .filter(([no, v]) => v && v.plate && (!ONLY || ONLY.includes(no)))
    .map(([no, v]) => ({ no, plate: v.plate }));

  const out = {};
  let foundCount = 0;
  let photoCount = 0;
  const startedAt = Date.now();

  for (const [i, t] of targets.entries()) {
    const row = byPlate.get(normPlate(t.plate));
    if (!row) {
      out[t.no] = { no: t.no, plate: t.plate, found: false, hasPhoto: false, note: 'fotobus 清单中无此车牌' };
      continue;
    }
    foundCount++;
    const rec = {
      no: t.no,
      plate: t.plate,
      found: true,
      vid: row.id,
      url: `https://fotobus.msk.ru/vehicle/${row.id}/`,
      hasPhoto: row.hasPhoto,
      photoUrl: '',
      photoDate: '',
      model: row.model,
      chassis: row.chassis,
      operator: row.operator,
      note: row.note,
      fotobusNo: row.no,
    };
    if (row.hasPhoto) {
      const html = await fetchText(rec.url, path.join(CACHE_DIR, `v_${row.id}.json`));
      const photos = parsePhotos(html);
      rec.photos = photos;
      if (photos.length) {
        photoCount++;
        const best = photos.slice().sort((a, b) => (b.d || '').localeCompare(a.d || ''))[0];
        rec.photoUrl = best.pg;
        rec.photoDate = best.d;
      } else {
        rec.hasPhoto = false;
      }
    }
    out[t.no] = rec;
    if ((i + 1) % 10 === 0) {
      fs.writeFileSync(OUT_FILE, JSON.stringify(out));
      console.log(`  … ${i + 1}/${targets.length}（有记录 ${foundCount}，有照片 ${photoCount}，请求 ${reqCount}）`);
    }
  }

  fs.writeFileSync(OUT_FILE, JSON.stringify(out));
  const elapsed = (Date.now() - startedAt) / 1000;
  console.log(`\n完成：车牌目标 ${targets.length}，fotobus 有记录 ${foundCount}，其中有照片 ${photoCount}，请求 ${reqCount}，耗时 ${elapsed.toFixed(1)}s`);
  console.log('输出：', path.relative(ROOT, OUT_FILE));
})();
