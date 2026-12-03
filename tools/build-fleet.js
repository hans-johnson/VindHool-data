'use strict';
/**
 * 生成 data/fleet.json（车队号 → 车型/车牌/车库/照片）和 data/models.json（车型目录）。
 *
 * 覆盖来源：
 *   busphoto.eu  list.php?did=（De Lijn 车库）、list.php?cid=（比利时城市，含分包商）
 *   transphoto.org list.php?did=（De Lijn 集团页车库，含 2024–25 新车）
 *
 * 用法: node tools/build-fleet.js [--no-photos] [--max-pages 20]
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');
const { parseRows, decode } = require('../lib/fleet');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'data', 'fleet.json');
const MODELS_OUT = path.join(ROOT, 'data', 'models.json');
const PHOTO_CACHE = path.join(ROOT, 'data', 'photo-cache.json');
const args = process.argv.slice(2);
const maxPages = Number((args[args.indexOf('--max-pages') + 1] || 20)) || 20;
const withPhotos = !args.includes('--no-photos');
const tramOnly = args.includes('--tram-only');

const DEPOTS = [
  [14237, 'De Lijn (Antwerpen)', 'Antwerpen'],
  [14238, 'De Lijn (Limburg)', 'Limburg'],
  [14349, 'De Lijn (Oost-Vlaanderen)', 'Oost-Vlaanderen'],
  [12327, 'De Lijn (West-Vlaanderen)', 'West-Vlaanderen'],
  [14347, 'De Lijn', 'Vlaanderen'],
  [14225, 'De Lijn', 'Vlaanderen'],
];
const CITIES = [
  [4541, 'Antwerpen'],
  [4506, 'Ghent'],
  [4542, 'Hasselt'],
  [4544, 'Leuven'],
  [4505, 'Brugge'],
  [1903, 'Brussels'],
];
// transphoto De Lijn 集团页 /group/112/ 下的车库（did → 名称，城市）
const TP_DEPOTS = [
  [5366, 'De Lijn (Antwerpen)', 'Antwerpen'],

  /* 有轨电车在城市/系统页的「трамвай」分类下，和公交车库不是同一页：
     list.php?cid=297&t=1 = 安特卫普有轨电车（7xxx 段） */
  [297, 'De Lijn (Antwerpen) tram', 'Antwerpen', 'tram'],
  [1165, 'De Lijn (Kusttram)', 'Oostende'],      // 海岸轻轨：必须按系统/车库页抓，全局车号搜索对纯数字无效
  [8054, 'De Lijn (Mechelen)', 'Mechelen'],
  [6767, 'Hendriks Personenvervoer', 'Antwerpen'],
  [8580, 'M4A (De Hauwere)', 'Antwerpen'],
  [4587, 'De Lijn', 'Brugge'],
  [8652, 'Modern Toerisme-Van Riet', 'Brussels'],
  [5953, 'De Lijn', 'Ghent'],
  [6768, 'Sylvae Tours', 'Ghent'],
  [6845, 'Van Hoorebeke en Zoon', 'Ghent'],
  [8036, 'Ganda Cars', 'Ghent'],
  [5363, 'De Lijn', 'Leuven'],
  [7293, 'De Lijn', 'Kortrijk'],
  [7477, 'Demuynck & Vansteelandt', 'Kortrijk'],
  [6416, 'Parmentier Autobus', 'Kortrijk'],
  [8549, 'Mandel Car Toerisme', 'Kortrijk'],
  [8055, 'De Lijn', 'Sint-Niklaas'],
  [7158, 'De Hauwere (Lebbeke)', 'Sint-Niklaas'],
  [8452, 'Heyvaert & Spinnoy (Lebbeke)', 'Sint-Niklaas'],
  [4588, 'Hageland / Van Mullem (Multiobus)', 'Tienen'],
  [7731, 'De Morgenstond', 'Hasselt'],
  [7793, 'Teyssen', 'Hasselt'],
  [7905, 'De Wilg Touringcarbedrijf', 'Hasselt'],
  [8554, 'Staf Cars', 'Hasselt'],
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchHtml(url, tries = 3) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await getText(url, { timeout: 120000 });
      // Cloudflare 挑战页：识别后立即放弃，不重试（重试只会加重拦截）
      if (/__cf_chl_|Just a moment|Checking your browser|Attention Required/i.test(r.text || '')) {
        throw new Error('CF_CHALLENGE');
      }
      if (r.status === 200 && r.text.length > 2000) return r.text;
    } catch (e) {
      if (e && e.message === 'CF_CHALLENGE') throw e;
      if (i === tries - 1) throw e;
    }
    // 退避：首轮 5 秒，之后 30 秒（串行、不并发）
    await sleep(i === 0 ? 5000 : 30000);
  }
  throw new Error('HTTP 失败: ' + url);
}

async function pool(items, worker, concurrency = 6) {
  let i = 0;
  const run = async () => {
    while (i < items.length) await worker(items[i++]).catch(() => {});
  };
  await Promise.all(Array.from({ length: concurrency }, run));
}

(async () => {
  const vehicles = {};
  const sources = [];
  const photoCache = fs.existsSync(PHOTO_CACHE) ? JSON.parse(fs.readFileSync(PHOTO_CACHE, 'utf8')) : {};
  // --tram-only：在已有车队库上增量补抓有轨电车系统页，不重跑全部车库
  if (tramOnly) {
    const old = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    for (const [no, a] of Object.entries(old.vehicles || {})) vehicles[no] = a;
    sources.push(...(old.sources || []));
  }
  const score = (r) => (r.model ? 2 : 0) + (r.p ? 2 : 0) + (r.plate ? 1 : 0) + (r.site === 'busphoto' ? 1 : 0);
  /* 同一个车号可能同时出现在 busphoto 与 transphoto：
     保留两条候选（按信息完整度排序，arr[0] 为主），后续 details 抓取时优先取「有底盘」的那条。 */
  const add = (row, meta) => {
    const rec = {
      model: row.model,
      plate: row.plate,
      depot: meta.depot || row.facility || '',
      city: meta.city || '',
      site: meta.site,
      did: meta.did,
      url: row.url,
      p: '',
    };
    const list = vehicles[row.no] || (vehicles[row.no] = []);
    const same = list.find((x) => x.site === rec.site && x.url === rec.url);
    if (same) {
      for (const k of ['model', 'plate', 'depot', 'city', 'url']) if (!same[k] && rec[k]) same[k] = rec[k];
    } else {
      const kept = list[0] && list[0].p;
      list.push(rec);
      list.sort((a, b) => score(b) - score(a));
      if (list.length > 3) list.length = 3;
      if (kept && !list[0].p) list[0].p = kept;   // 原有照片缩略图只挂在主记录上
    }
  };

  async function crawl(site, id, depot, city, kind) {
    // 两站的分页参数都是 st=（偏移量），每页 500 条
    const base = site === 'busphoto'
      ? `https://busphoto.eu/list.php?${kind}=${id}`
      : kind === 'tram'
        ? `https://transphoto.org/list.php?cid=${id}&t=1`
        : `https://transphoto.org/list.php?did=${id}`;
    const meta = { site, did: id, depot, city };
    const src = { site, url: base, depot: depot || '', city: city || '', pages: 0 };
    sources.push(src);
    let empty = 0;
    for (let off = 0, page = 1; page <= maxPages; page++, off += 500) {
      const url = `${base}&st=${off}`;
      let rows;
      try { rows = parseRows(await fetchHtml(url), site); } catch (e) { console.log(`  ${url} ERR ${e.message}`); break; }
      if (!rows.length) { if (++empty >= 2) break; continue; }
      empty = 0;
      src.pages = page;
      for (const row of rows) add(row, meta);
      console.log(`  ${url} → ${rows.length} 行`);
      // 有轨电车系统页：慢一点，串行 + 3~6 秒抖动
      await sleep(kind === 'tram' ? 3000 + Math.random() * 3000 : 500 + Math.random() * 400);
    }
  }

  if (tramOnly) {
    console.log('增量模式：只抓 transphoto 有轨电车系统页 ...');
    for (const [id, depot, city, kind] of TP_DEPOTS) {
      if (kind === 'tram') await crawl('transphoto', id, depot, city, 'tram');
    }
  } else {
    console.log('1/5 busphoto De Lijn 车库 ...');
    for (const [did, depot, city] of DEPOTS) await crawl('busphoto', did, depot, city, 'did');
    console.log('2/5 busphoto 比利时城市（含 Antwerpen 分包商）...');
    for (const [cid, city] of CITIES) await crawl('busphoto', cid, '', city, 'cid');
    console.log('3/5 transphoto De Lijn 车库/分包商 ...');
    for (const [did, depot, city, kind] of TP_DEPOTS) await crawl('transphoto', did, depot, city, kind || 'did');
  }

  let modelsOut;
  if (tramOnly) {
    modelsOut = fs.existsSync(MODELS_OUT) ? JSON.parse(fs.readFileSync(MODELS_OUT, 'utf8')) : {};
  } else {
    console.log('4/5 busphoto 车型目录 ...');
    const models = {};
    try {
      const html = await fetchHtml('https://busphoto.eu/models.php');
      for (const m of html.matchAll(/href="\/model\/(\d+)\/"[^>]*>([^<]*)</g)) models[decode(m[2])] = Number(m[1]);
      console.log(`  车型目录 ${Object.keys(models).length} 条`);
    } catch (e) { console.log('  车型目录抓取失败:', e.message); }
    modelsOut = models;
  }

  // 无论是否重抓照片，都先把已有照片缓存挂回去（--no-photos 时不会丢旧缩略图）
  for (const [no, a] of Object.entries(vehicles)) if (!a[0].p && photoCache[no]) a[0].p = photoCache[no];

  if (withPhotos) {
    const todo = Object.entries(vehicles).filter(([no, a]) => a[0].url && !a[0].p && photoCache[no] === undefined);
    console.log(`5/5 抓取车辆照片缩略图 ${todo.length} 个 ...`);
    let done = 0;
    await pool(todo, async ([no, a]) => {
      try {
        const html = await fetchHtml(a[0].url.split('#')[0], 2);
        const m = html.match(/https:\/\/s\d\.busphoto\.eu\/photo\/[0-9/]+\/[0-9]+_s\.jpg/);
        photoCache[no] = m ? m[0] : '';
      } catch { photoCache[no] = ''; }
      if (++done % 200 === 0) {
        console.log(`  照片 ${done}/${todo.length}`);
        fs.writeFileSync(PHOTO_CACHE, JSON.stringify(photoCache));
      }
    }, 6);
    for (const [no, a] of Object.entries(vehicles)) if (!a[0].p && photoCache[no]) a[0].p = photoCache[no];
    fs.writeFileSync(PHOTO_CACHE, JSON.stringify(photoCache));
  }

  let coverage = null;
  const snap = path.join(ROOT, 'data', 'rt-cache.json');
  if (fs.existsSync(snap)) {
    const feed = JSON.parse(fs.readFileSync(snap, 'utf8'));
    const live = new Set();
    for (const e of feed.feed ? feed.feed.entity : []) {
      const v = e.tripUpdate && e.tripUpdate.vehicle && e.tripUpdate.vehicle.id;
      if (v) live.add(String(v));
    }
    const matched = [...live].filter((n) => vehicles[n]).length;
    coverage = { liveVehicles: live.size, matched, pct: +(matched / live.size * 100).toFixed(1), snapshotAt: feed.fetchedAt };
    console.log(`  实时覆盖 ${matched}/${live.size} = ${coverage.pct}%`);
  }

  const db = {
    builtAt: new Date().toISOString(),
    fetchedAt: new Date().toISOString(),
    source: 'busphoto.eu + transphoto.org',
    coverage,
    sources,
    vehicles,
  };
  // Windows 上杀毒/索引会短暂占用目标 json（EPERM）。先写到系统临时目录，再改名/copy 回来。
  const os = require('os');
  const writeRetry = (p, s) => {
    const tmp = path.join(os.tmpdir(), 'fleet-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.json');
    fs.writeFileSync(tmp, s);
    for (let i = 0; i < 12; i++) {
      try { fs.copyFileSync(tmp, p); try { fs.unlinkSync(tmp); } catch { } return; }
      catch (e) {
        if (e.code !== 'EPERM' && e.code !== 'EBUSY' && e.code !== 'EACCES') throw e;
        if (i === 11) { console.log('写入目标文件失败，结果留在：' + tmp); throw e; }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700 * (i + 1));
      }
    }
  };
  writeRetry(OUT, JSON.stringify(db));
  writeRetry(MODELS_OUT, JSON.stringify(modelsOut));
  const n = Object.keys(vehicles).length;
  console.log(`完成：${n} 个车队号，data/fleet.json ${(fs.statSync(OUT).size / 1024).toFixed(0)}KB`);
})();
