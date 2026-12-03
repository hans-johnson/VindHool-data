'use strict';
/**
 * 补全站点索引：从 De Lijn 官网的 Next.js 数据接口按站点号取「站名 / 城市 / 坐标」，
 * 写入 data/stops-full.ndjson（可断点续跑），并合并进 data/index.json 的 stops。
 *
 * 站点号集合来自：实时 feed 出现过的全部 stopId ∪ 现有 index.json 站点。
 * 目的：原来只有 3479 个站名、其中 2046 个有坐标，导致实时车辆找不到「下一站坐标」。
 *
 * 用法: node tools/build-stops-full.js [--limit 500] [--concurrency 8]
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');

const ROOT = path.join(__dirname, '..');
const IDX = path.join(ROOT, 'data', 'index.json');
const RT = path.join(ROOT, 'data', 'rt-cache.json');
const LOG = path.join(ROOT, 'data', 'stops-full.ndjson');
const args = process.argv.slice(2);
const limit = Number((args[args.indexOf('--limit') + 1] || 0)) || 0;
const concurrency = Number((args[args.indexOf('--concurrency') + 1] || 8)) || 8;

let lastErr = '';
function append(line) {
  for (let i = 0; i < 6; i++) {
    try { fs.appendFileSync(LOG, line + '\n'); return true; } catch (e) { lastErr = e.code; }
  }
  return false;
}

async function buildId() {
  const r = await getText('https://www.delijn.be/nl/haltes/102313/', { timeout: 25000 });
  const m = (r.text.match(/__NEXT_DATA__[^>]*>([\s\S]*?)<\/script>/) || [])[1];
  if (!m) throw new Error('取不到 buildId');
  return JSON.parse(m).buildId;
}

(async () => {
  const idx = JSON.parse(fs.readFileSync(IDX, 'utf8'));
  const have = {};
  if (fs.existsSync(LOG)) {
    for (const line of fs.readFileSync(LOG, 'utf8').split('\n')) {
      const p = line.split('\t');
      if (p[0]) have[p[0]] = true;
    }
  }
  const ids = new Set(Object.keys(idx.stops));
  if (fs.existsSync(RT)) {
    const feed = JSON.parse(fs.readFileSync(RT, 'utf8'));
    for (const e of feed.feed ? feed.feed.entity : []) {
      for (const s of (e.tripUpdate && e.tripUpdate.stopTimeUpdate) || []) {
        if (s.stopId) ids.add(String(s.stopId).replace(/^gs:delijn:/, ''));
      }
    }
  }
  let todo = [...ids].filter((id) => !have[id] && /^[0-9]{6,7}$/.test(id));
  if (limit) todo = todo.slice(0, limit);
  console.log(`站点号 ${ids.size}，已有 ${Object.keys(have).length}，待抓 ${todo.length}，并发 ${concurrency}`);

  const bid = await buildId();
  console.log('buildId', bid);

  let done = 0, got = 0, fail = 0;
  const t0 = Date.now();
  let i = 0;
  const worker = async () => {
    while (i < todo.length) {
      const id = todo[i++];
      let row = '';
      try {
        let r = await getText(`https://www.delijn.be/_next/data/${bid}/nl/haltes/${id}.json`, { timeout: 20000 });
        if (r.status === 403) {
          await new Promise((res) => setTimeout(res, 1200));
          r = await getText(`https://www.delijn.be/_next/data/${bid}/nl/haltes/${id}.json`, { timeout: 20000 });
        }
        if (r.status === 200) {
          const j = JSON.parse(r.text);
          const s = j.pageProps && j.pageProps.stopStates && j.pageProps.stopStates.states
            && j.pageProps.stopStates.states[0];
          const c = (s && (s.coordinate || (s.place && s.place.coordinate))) || null;
          const name = s && s.place ? s.place.description : '';
          if (c && name) { row = [id, name, (s.address && s.address.city) || '', c.latitude, c.longitude].join('\t'); got++; }
        }
      } catch (e) { lastErr = e.message; }
      if (!row) fail++;
      if (!append(row ? row : id)) lastErr = 'append ' + lastErr;
      done++;
      if (done % 100 === 0) console.log(`  ${done}/${todo.length} 成功 ${got} 失败 ${fail} ${((Date.now() - t0) / 1000).toFixed(0)}s ${lastErr}`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  // 合并进 index.json
  let merged = 0;
  for (const line of fs.readFileSync(LOG, 'utf8').split('\n')) {
    const p = line.split('\t');
    if (!p[0] || !p[1]) continue;
    const lat = Number(p[3]), lon = Number(p[4]);
    if (!lat || !lon) continue;
    idx.stops[p[0]] = { n: p[1], p: p[2] || '', lat, lon };
    merged++;
  }
  const out = JSON.stringify(idx);
  for (let k = 0; k < 10; k++) { try { fs.writeFileSync(IDX, out); break; } catch { /* 重试 */ } }
  console.log(`完成：本轮 ${done}，成功 ${got}，失败 ${fail}，合并 ${merged}，index.stops 共 ${Object.keys(idx.stops).length}，用时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
})();
