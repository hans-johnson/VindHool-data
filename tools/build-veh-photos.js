'use strict';
/**
 * 车辆照片选取：严格按类型分源、按来源顺序兜底，绝不跨源取「最新」：
 *   公交 busphoto → fotobus.msk.ru → transphoto；电车只 transphoto；类型未知只 busphoto/fotobus。
 *   每个来源内部才按拍摄日期取最新；候选车型被判为另一类（公交页出现电车 PCC 等）直接丢弃。
 * zone01：只有 HTML 页面、robots.txt 为 Disallow: /，且没有可构造的稳定车号链接。
 *   本轮明确不抓取、不写入本地照片/车型字段；将来若确认稳定 URL 模板，可在各类型 order 最前面补上。
 *
 * 为什么在构建期做：页面是单文件离线页，浏览器端直连 transphoto / fotobus 会被 CORS / Cloudflare 拦掉；
 * 而 transphoto 的车号必须带系统/车库上下文才查得到——这里用 data/fleet.json 里
 * 已经按车库/系统页抓好的车辆页 URL（did / cid / t=1），等价于「限定系统再查车号」。
 * fotobus 的搜索要登录，改用公开的 De Lijn 车辆清单（/list.php?loid=2033）按车牌匹配到车辆页。
 *
 * 输入：data/fleet.json（含同一车号在 busphoto / transphoto 的多条候选）
 * 输出：data/veh-photos.json  { meta, v: { 车号: [缩略图, 拍摄日期 YYYY-MM-DD, 照片页, 站点, 车型] } }
 * 缓存：data/veh-photo-cache.json（按车辆页 URL），失败（Cloudflare/超时）不写结果，等价「暂无」
 *
 * 用法: node tools/build-veh-photos.js [--force] [--only 6111,9640] [--no-fotobus]
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');

const ROOT = path.join(__dirname, '..');
const FLEET = path.join(ROOT, 'data', 'fleet.json');
const OUT = path.join(ROOT, 'data', 'veh-photos.json');
const CACHE = path.join(ROOT, 'data', 'veh-photo-cache.json');
/* 类型表（数据侧产出，266 条车型）；构建期拿不到车辆当前线路，所以按车型判类型：
   电车 → 只请求 transphoto；公交 → 三站；类型不确定 → 只请求 busphoto / fotobus。 */
const MODEL_MODES = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'model-modes.json'), 'utf8')) || {}; }
  catch (e) { return {}; }
})();
/* Windows 上长期抓取时 data/ 里的缓存文件偶尔被占用（EPERM），双写一份到临时目录兜底 */
const CACHE_BAK = 'C:/Users/PHANT/Documents/Trae-CN/temp_20261105_02/veh-photo-cache.json';
const args = process.argv.slice(2);
const force = args.includes('--force');
const onlyIdx = args.indexOf('--only');
const only = onlyIdx >= 0 ? new Set(String(args[onlyIdx + 1] || '').split(',').map((s) => s.trim())) : null;
/* --out=PATH   结果写到别处（抽样验证时不动 data/veh-photos.json）
   --no-cache   只读缓存、不写缓存（彻底不动数据目录） */
const outIdx = args.findIndex((a) => a.startsWith('--out='));
const OUT_FILE = outIdx >= 0 ? args[outIdx].slice(6) : OUT;
const noCacheWrite = args.includes('--no-cache');

const EN_MONTH = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
const RU_MONTH = { 'января': 1, 'февраля': 2, 'марта': 3, 'апреля': 4, 'мая': 5, 'июня': 6, 'июля': 7, 'августа': 8, 'сентября': 9, 'октября': 10, 'ноября': 11, 'декабря': 12 };
const pad = (n) => String(n).padStart(2, '0');

/* 车型大类：同一车号在两站可能是完全不同的车（例：busphoto 的 10 号是客车，transphoto 的 10 号是安特卫普博物馆电车）。
   类型不同就不合并，避免把另一辆车的照片挂上来。
   类型优先取 model-modes.json（数据侧产出），查不到再落到原关键字；空车型 → null（不确定） */
function modelMode(name) {
  const nm = String(name || '').trim();
  if (!nm) return null;
  const mm = MODEL_MODES[nm];
  if (mm === 'tram' || mm === 'bus') return mm;
  return /(urbos|hermelijn|albatros|pcc|cgta|flexity|t2000|bombardier|siemens|motor car|tram|моторн|вагон|трамвай)/i.test(nm) ? 'tram' : 'bus';
}
function isTramModel(name) { return modelMode(name) === 'tram'; }
/* 整车类型：同一车号的多条候选要能合成一个类型；电车/客车混杂（号段撞车）→ null（不确定） */
function vehMode(arr) {
  const set = new Set();
  for (const x of arr || []) { const m = modelMode(x && x.model); if (m) set.add(m); }
  return set.size === 1 ? [...set][0] : null;
}

/** "Saturday, January 30, 2016" / "26 October 2026" / "13.12.2018" → YYYY-MM-DD */
function parseDate(s) {
  if (!s) return '';
  const t = String(s);
  let m = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(t);
  if (m) return `${m[3]}-${pad(m[2])}-${pad(m[1])}`;
  m = new RegExp(`(?:\\w+day,?\\s*)?(${Object.keys(EN_MONTH).join('|')})\\s+(\\d{1,2}),?\\s+(\\d{4})`, 'i').exec(t);
  if (m) return `${m[3]}-${pad(EN_MONTH[m[1].toLowerCase()])}-${pad(m[2])}`;
  m = new RegExp(`(\\d{1,2})\\s+(${Object.keys(EN_MONTH).join('|')})\\s+(\\d{4})`, 'i').exec(t);
  if (m) return `${m[3]}-${pad(EN_MONTH[m[2].toLowerCase()])}-${pad(m[1])}`;
  m = new RegExp(`(\\d{1,2})\\s+(${Object.keys(RU_MONTH).join('|')})\\s+(\\d{4})`, 'i').exec(t);
  if (m) return `${m[3]}-${pad(RU_MONTH[m[2].toLowerCase()])}-${pad(m[1])}`;
  return '';
}

/**
 * 车辆页 → 照片块 [{u 缩略图直链, pg 照片页, d 拍摄日期 YYYY-MM-DD}]
 * 三站结构一致：<td class="pb_photo" ...><a href="/photo/<id>/?vid=..."><img ... data-src="..."></a></td>
 *                    <td class="pb_descr"> ... <p class="sm"><b><date></b> ...
 * fotobus 的日期是俄语（17 апреля 2018 г.），在 parseDate 里统一转 YYYY-MM-DD
 */
function parsePhotos(html, site) {
  const host = site === 'transphoto' ? 'https://transphoto.org' : site === 'fotobus' ? 'https://fotobus.msk.ru' : 'https://busphoto.eu';
  const out = [];
  for (const block of (html || '').split(/class="pb_photo"/).slice(1)) {
    const src = /data-src="([^"]+)"/.exec(block);
    if (!src) continue;
    const pg = /<a href="(\/photo\/\d+)/.exec(block);
    const descr = /<p class="sm">[\s\S]{0,200}?<b>([\s\S]*?)<\/b>/.exec(block);
    const u = src[1].startsWith('http') ? src[1] : host + src[1];
    out.push({ u, pg: pg ? host + pg[1] : '', d: parseDate(descr ? descr[1] : '') });
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchPage(url, site) {
  let u = url.split('#')[0];
  if (site === 'transphoto') u += (u.includes('?') ? '&' : '?') + 'lang=en';
  for (let i = 0; i < 2; i++) {
    try {
      const r = await getText(u, { timeout: 25000 });
      if (/__cf_chl_|Just a moment|Checking your browser|Attention Required/i.test(r.text || '')) return { err: 'CF' };
      if (r.status === 200 && r.text.length > 2000) return { photos: parsePhotos(r.text, site) };
      return { err: 'HTTP ' + r.status };
    } catch (e) {
      if (i === 1) return { err: e.message || 'NET' };
      await sleep(1500);
    }
  }
  return { err: 'NET' };
}

/* fotobus.msk.ru：按车牌搜索/照片搜索需要登录，但「De Lijn 车辆清单」与车辆页是公开的。
   清单：https://fotobus.msk.ru/list.php?loid=2033（分页 st=500/1000/1500），带车号+车牌；
   行内 link 带 class="nf" 表示该车没有照片 → 这类车不必抓车辆页。 */
const FOTOBUS_LIST = 'https://fotobus.msk.ru/list.php?loid=2033';
const normPlate = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
function parseFotobusList(html) {
  const rows = [];
  for (const b of (html || '').split('<tr class="s').slice(1)) {
    const n = /<td class="n"><a href="\/vehicle\/(\d+)\/"([^>]*)>([^<]+)</.exec(b);
    if (!n) continue;
    const g = /<td class="g"><a href="\/vehicle\/\d+\/"([^>]*)>([^<]+)</.exec(b);
    rows.push({ id: n[1], no: n[3].trim(), plate: g ? g[2].trim() : '', hasPhoto: !/class="nf"/.test(n[2]) });
  }
  return rows;
}
async function fetchFotobusRows() {
  const r0 = await getText(FOTOBUS_LIST, { timeout: 30000 });
  if (!r0 || r0.status !== 200) return [];
  const rows = parseFotobusList(r0.text);
  const sts = new Set();
  for (const m of r0.text.matchAll(/href="\?loid=2033&amp;st=(\d+)"/g)) sts.add(m[1]);
  for (const st of sts) {
    await sleep(400);
    try {
      const r = await getText(`${FOTOBUS_LIST}&st=${st}`, { timeout: 30000 });
      if (r && r.status === 200) rows.push(...parseFotobusList(r.text));
    } catch (e) { /* 单页失败就跳过，不影响另外两站 */ }
  }
  const seen = new Set();
  return rows.filter((x) => x.id && !seen.has(x.id) && seen.add(x.id));
}

async function pool(items, worker, concurrency) {
  let i = 0;
  let done = 0;
  const run = async () => {
    while (i < items.length) {
      const it = items[i++];
      await worker(it).catch(() => {});
      if (++done % 50 === 0) {
        flushCache();
        if (done % 100 === 0) console.log(`  ${done}/${items.length}`);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, run));
}

let cacheRef = null;
function flushCache() {
  if (!cacheRef || noCacheWrite) return;
  const txt = JSON.stringify(cacheRef);
  for (const p of [CACHE, CACHE_BAK]) {
    for (let i = 0; i < 3; i++) {
      try { fs.writeFileSync(p, txt); break; } catch (e) { /* 被占用就换下一份 / 重试 */ }
    }
  }
}

(async () => {
  const fleet = JSON.parse(fs.readFileSync(FLEET, 'utf8')).vehicles;
  const readCache = (p) => {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')) || {}; } catch (e) { return {}; }
  };
  const c1 = readCache(CACHE), c2 = readCache(CACHE_BAK);
  const cache = (!force && Object.keys(c1).length > Object.keys(c2).length) ? c1 : (!force ? c2 : {});
  cacheRef = cache;
  const jobs = [];
  const cand = {};
  const candModel = {};
  const modeByNo = {};

  const busPhotoId = (p) => (/\/photo\/[0-9/]+\/(\d+)_s\.jpg/.exec(p) || [])[1] || '';
  const busPageOf = (p) => { const id = busPhotoId(p); return id ? `https://busphoto.eu/photo/${id}/` : ''; };

  /* fotobus 第三站：先拉公开清单 → 车牌 → 车辆页（只抓有照片的） */
  const fbByPlate = new Map();
  if (!args.includes('--no-fotobus')) {
    try {
      console.log('fotobus：拉取 De Lijn 公开车辆清单 ...');
      const fb = await fetchFotobusRows();
      for (const r of fb) if (r.plate && r.hasPhoto) fbByPlate.set(normPlate(r.plate), r);
      console.log(`  fotobus 清单 ${fb.length} 辆；有照片且可按车牌匹配 ${fbByPlate.size}`);
    } catch (e) { console.log('  fotobus 清单失败（跳过第三站）：' + (e.message || e)); }
  }

  const modeStat = { tram: 0, bus: 0, unk: 0 };
  for (const [no, arr] of Object.entries(fleet)) {
    if (only && !only.has(no)) continue;
    const bus = arr.find((x) => x.site === 'busphoto' && x.p) || arr.find((x) => x.site === 'busphoto') || null;
    const tp = arr.find((x) => x.site === 'transphoto') || null;
    const p = bus && bus.p;
    /* 类型分流：电车 → 只请求 transphoto；公交 → busphoto / fotobus / transphoto 三站；
       类型不确定（含号段撞车）→ 只请求 busphoto / fotobus，绝不拿 transphoto 的电车图硬配 */
    const vmode = vehMode(arr);
    const allowBus = vmode !== 'tram';
    const allowTp = vmode === 'tram' || vmode === 'bus';
    modeStat[vmode || 'unk']++;
    const sameType = !(bus && tp) || isTramModel(bus.model) === isTramModel(tp.model);
    const useTp = allowTp && tp && (!p || sameType);
    const fbRow = allowBus ? fbByPlate.get(normPlate(arr[0] && arr[0].plate)) : null;
    modeByNo[no] = vmode;

    /* 各来源只登记候选，不在此处定胜负：最终按「类型分源 + 源内取最新」的顺序挑选 */
    if (allowBus && p) {
      cand[no] = cand[no] || {};
      cand[no].busphoto = [p, '', busPageOf(p)];
      candModel[no] = candModel[no] || {};
      candModel[no].busphoto = bus.model || '';
    }
    if (useTp && tp && tp.url) jobs.push({ no, site: 'transphoto', url: tp.url, model: tp.model || '', hasBus: !!p });
    if (allowBus && p && tp && sameType && tp.url) jobs.push({ no, site: 'busphoto', url: bus.url, p, hasBus: true });
    if (fbRow) jobs.push({ no, site: 'fotobus', url: `https://fotobus.msk.ru/vehicle/${fbRow.id}/`, hasBus: !!p });
    if (only) {
      const sites = [allowBus && p ? 'busphoto' : '', fbRow ? 'fotobus' : '', useTp ? 'transphoto' : ''].filter(Boolean);
      console.log(`  ${no} | ${(arr[0] && arr[0].model) || '—'} | ${vmode || '未知'} | 请求 ${sites.join(' + ') || '（无）'}`);
    }
  }
  if (only) console.log(`抽样类型分布：电车 ${modeStat.tram} / 公交 ${modeStat.bus} / 不确定 ${modeStat.unk}`);

  if (jobs.length) console.log(`需要抓取 ${jobs.length} 个车辆页 ...`);
  await pool(jobs, async (j) => {
    const key = j.site + '|' + j.url;
    let hit = cache[key];
    if (!hit || force) {
      hit = await fetchPage(j.url, j.site);
      // 只有成功（含「确实没有照片」）才写缓存；CF/超时不缓存，下次还能重试
      if (!hit.err) cache[key] = hit;
      await sleep(300);
    }
    if (!hit || hit.err || !hit.photos || !hit.photos.length) return;

    if (j.site === 'transphoto') {
      // transphoto 页面默认按日期倒序，但仍按日期取最大值，避免隐藏/次要照片顺序不同
      const best = hit.photos.reduce((a, b) => (b.d > a.d ? b : a), hit.photos[0]);
      cand[j.no] = cand[j.no] || {};
      if (!cand[j.no].transphoto) {
        cand[j.no].transphoto = [best.u, best.d, best.pg];
        candModel[j.no] = candModel[j.no] || {};
        candModel[j.no].transphoto = j.model || '';
      }
    } else if (j.site === 'fotobus') {
      const best = hit.photos.reduce((a, b) => (b.d > a.d ? b : a), hit.photos[0]);
      cand[j.no] = cand[j.no] || {};
      if (!cand[j.no].fotobus) {
        cand[j.no].fotobus = [best.u, best.d, best.pg];
        candModel[j.no] = candModel[j.no] || {};
        candModel[j.no].fotobus = '';
      }
    } else {
      // busphoto：只找缩略图对应的那张照片的拍摄日期
      const id = busPhotoId(j.p);
      const hitPhoto = hit.photos.find((x) => x.u.includes('/' + id + '_s.jpg'));
      if (hitPhoto && hitPhoto.d && cand[j.no] && cand[j.no].busphoto) cand[j.no].busphoto[1] = hitPhoto.d;
    }
  }, 4);

  /* 定胜负：严格按类型分源，且分源是有顺序的兜底，不并列取最新：
       tram → 只用 transphoto
       bus  → 先 busphoto，再 fotobus，两者都没有才 fallback transphoto（且该页车型必须也是公交）
       未知 → busphoto + fotobus，绝不碰 transphoto
     每个来源内部才按拍摄日期取最新（已在上面 reduce 完成）。
     候选车型被判为另一类（公交卡拿到电车图 / 电车卡拿到公交图）→ 直接丢弃 */
  const picked = {};
  for (const [no, c] of Object.entries(cand)) {
    const vmode = modeByNo[no] || null;
    const modelOf = (site) => ((candModel[no] || {})[site]) || '';
    const compatible = (site) => {
      const m = modelMode(modelOf(site));
      if (site === 'transphoto') {
        if (vmode === 'tram') return m === 'tram' || m === null;
        if (vmode === 'bus') return m === 'bus';       // 公交只认确认为公交车型的 transphoto 兜底
        return false;                                  // 类型未知：不碰 transphoto
      }
      return !vmode || m === null || m === vmode;      // busphoto / fotobus 是公交站，出现电车车型同样丢弃
    };
    const order = vmode === 'tram' ? ['transphoto']
      : vmode === 'bus' ? ['busphoto', 'fotobus', 'transphoto']
        : ['busphoto', 'fotobus'];
    for (const site of order) {
      const x = c[site];
      if (!x || !compatible(site)) continue;
      picked[no] = [x[0], x[1], x[2], site, modelOf(site)];
      break;
    }
  }

  flushCache();
  const v = {};
  for (const [no, a] of Object.entries(picked)) v[no] = a;
  const db = {
    builtAt: new Date().toISOString(),
    counts: {
      total: Object.keys(fleet).length,
      withPhoto: Object.keys(v).length,
      transphoto: Object.values(v).filter((x) => x[3] === 'transphoto').length,
      busphoto: Object.values(v).filter((x) => x[3] === 'busphoto').length,
      fotobus: Object.values(v).filter((x) => x[3] === 'fotobus').length,
      noPhoto: Object.keys(fleet).length - Object.keys(v).length,
    },
    v,
  };
  const txt = JSON.stringify(db);
  let ok = false;
  for (let i = 0; i < 6; i++) {
    try { fs.writeFileSync(OUT_FILE, txt); ok = true; break; } catch (e) { await sleep(500); }
  }
  if (!ok) {
    fs.writeFileSync('C:/Users/PHANT/Documents/Trae-CN/temp_20261105_02/veh-photos.json', txt);
    console.log('注意：veh-photos.json 写入失败，已写到临时目录');
    return;
  }
  console.log('完成：', JSON.stringify(db.counts), `${path.basename(OUT_FILE)} ${(fs.statSync(OUT_FILE).size / 1024).toFixed(0)}KB`);
  if (only) for (const [no, a] of Object.entries(v)) console.log(`  ${no} → ${a[3]} · ${a[1] || '日期未知'} · ${a[0]}`);
})();
