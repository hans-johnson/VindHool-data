'use strict';
/**
 * 用 De Lijn 官网的站点 sitemap（/nl/sitemaps/haltes.xml，约 5,663 个站）补全站点库。
 * 原 index.json 的站点只来自「当天正在跑的 361 条线路」里的少量站台，因此可选列表明显不全。
 *
 * 每个站点页的 __NEXT_DATA__ 里有 stopStates.states[0]：站名 / 城市 / 坐标。
 * 分批运行（--limit），每批结束合并写回 data/index.json（避免 Windows 下高频写同一文件报 EPERM）。
 *
 * 用法: node tools/build-stops-sitemap.js [--limit 1500] [--concurrency 6]
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');

const ROOT = path.join(__dirname, '..');
const IDX = path.join(ROOT, 'data', 'index.json');
const SM = path.join(ROOT, 'data', 'stops-sitemap.json');
const args = process.argv.slice(2);
const limit = Number((args[args.indexOf('--limit') + 1] || 0)) || 0;
const concurrency = Number((args[args.indexOf('--concurrency') + 1] || 6)) || 6;
const delay = Number((args[args.indexOf('--delay') + 1] || 120)) || 0;
const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : '';

function parseNextData(html) {
  const i = html.indexOf('id="__NEXT_DATA__"');
  if (i < 0) return null;
  const start = html.indexOf('>', i) + 1;
  const end = html.indexOf('</script>', start);
  try { return JSON.parse(html.slice(start, end)); } catch { return null; }
}

async function sitemapIds() {
  if (fs.existsSync(SM)) {
    const j = JSON.parse(fs.readFileSync(SM, 'utf8'));
    if (j.ids && j.ids.length) return j.ids;
  }
  const r = await getText('https://www.delijn.be/nl/sitemaps/haltes.xml', { timeout: 40000 });
  const ids = [...new Set([...r.text.matchAll(/haltes\/(\d+)\//g)].map((m) => m[1]))];
  fs.writeFileSync(SM, JSON.stringify({ fetchedAt: new Date().toISOString(), ids }));
  return ids;
}

(async () => {
  const idx = JSON.parse(fs.readFileSync(IDX, 'utf8'));
  const ids = await sitemapIds();
  const todo = ids.filter((id) => {
    const s = idx.stops[id];
    return !s || !s.lat || !s.lon || !s.n;
  });
  const batch = limit ? todo.slice(0, limit) : todo;
  const extra = {};                       // 本次新抓到的站点，单独保存，便于中途崩溃后合并
  console.log(`站点目录 ${ids.length}，已完整 ${ids.length - todo.length}，本批 ${batch.length}，并发 ${concurrency}`);

  let ok = 0, fail = 0, blocked = 0, i = 0, lastFlush = 0;
  const t0 = Date.now();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const flush = () => {
    if (!outFile) return;
    try { fs.writeFileSync(outFile, JSON.stringify(extra)); lastFlush = Date.now(); } catch { /* 下次再写 */ }
  };
  const worker = async () => {
    while (i < batch.length) {
      const id = batch[i++];
      try {
        let r = await getText(`https://www.delijn.be/nl/haltes/${id}/`, { timeout: 20000 });
        if (r.status === 403 || r.status === 429) {
          blocked++;
          await sleep(20000);                      // 被限流：等一会儿再试一次
          r = await getText(`https://www.delijn.be/nl/haltes/${id}/`, { timeout: 20000 });
        }
        if (r.status !== 200) { fail++; await sleep(delay); continue; }
        const j = parseNextData(r.text);
        const st = j && j.props && j.props.pageProps && j.props.pageProps.stopStates
          && j.props.pageProps.stopStates.states && j.props.pageProps.stopStates.states[0];
        const c = st && (st.coordinate || (st.place && st.place.coordinate));
        if (st && st.place && c) {
          idx.stops[id] = extra[id] = {
            n: st.place.description,
            p: (st.address && st.address.city) || '',
            lat: c.latitude, lon: c.longitude,
          };
          ok++;
          if (outFile && ok % 150 === 0) flush();
        } else fail++;
      } catch { fail++; }
      if (delay) await sleep(delay);
      if ((ok + fail) % 200 === 0) console.log(`  ${ok + fail}/${batch.length} 成功 ${ok} 失败 ${fail} 限流 ${blocked} ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  flush();
  const out = JSON.stringify(idx);
  for (let k = 0; k < 10; k++) { try { fs.writeFileSync(IDX, out); break; } catch { /* 重试 */ } }
  console.log(`完成：成功 ${ok} 失败 ${fail}，index.stops 共 ${Object.keys(idx.stops).length}，有坐标 ${Object.values(idx.stops).filter((s) => s.lat && s.lon).length}，用时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
})();
