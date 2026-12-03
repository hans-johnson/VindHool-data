'use strict';
/**
 * 补全站点名：线路页只给出少量站名，其余站点按 haltnummer 逐页抓取站名页
 * （每页约 80KB，服务端内嵌 JSON），结果缓存在 data/stopnames.json，可断点续跑。
 *
 * 用法:
 *   node tools/build-stop-names.js                 # 默认补全 1xxxxx(安特卫普) 与 4xxxxx(林堡)
 *   node tools/build-stop-names.js --regions 1,2,3,4,5
 *   node tools/build-stop-names.js --limit 500     # 只补 500 个（调试用）
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');

const ROOT = path.join(__dirname, '..');
const IDX = path.join(ROOT, 'data', 'index.json');
const NAMES = path.join(ROOT, 'data', 'stopnames.json');

const args = process.argv.slice(2);
const get = (k, d) => { const i = args.indexOf('--' + k); return i >= 0 ? args[i + 1] : d; };
const regions = String(get('regions', '1,4')).split(',');
const limit = Number(get('limit', 0)) || Infinity;
const conc = Number(get('concurrency', 8)) || 8;

function parseName(html) {
  const i = html.indexOf('id="__NEXT_DATA__"');
  if (i < 0) return null;
  const st = html.indexOf('>', i) + 1;
  const j = JSON.parse(html.slice(st, html.indexOf('</script>', st)));
  const p = j.props.pageProps;
  const s = p.stopStates && p.stopStates.states && p.stopStates.states[0];
  if (!s || !s.longDescription) return null;
  return { n: s.longDescription, p: s.municipality && s.municipality.description || '' };
}

(async () => {
  const idx = JSON.parse(fs.readFileSync(IDX, 'utf8'));
  let cache = fs.existsSync(NAMES) ? JSON.parse(fs.readFileSync(NAMES, 'utf8')) : {};
  const ids = new Set();
  for (const l of Object.values(idx.lines)) for (const d of l.dirs) for (const s of d.stops) ids.add(s);
  const todo = [...ids].filter((id) => regions.includes(id[0]) && !cache[id]).slice(0, limit);
  console.log(`待补全 ${todo.length} 个站点（区域 ${regions.join(',')}），并发 ${conc}`);

  let done = 0;
  let i = 0;
  const workers = Array.from({ length: conc }, async () => {
    while (i < todo.length) {
      const id = todo[i++];
      try {
        let r = await getText(`https://www.delijn.be/nl/haltes/${id}/`, { timeout: 20000 });
        if (r.status === 403) {                       // 并发过高时会被限流，退避重试一次
          await new Promise((res) => setTimeout(res, 1500));
          r = await getText(`https://www.delijn.be/nl/haltes/${id}/`, { timeout: 20000 });
        }
        const info = r.status === 200 ? parseName(r.text) : null;
        if (info) cache[id] = info;
        else fs.writeFileSync(path.join(ROOT, 'data', 'stopnames-errors.log'), `${id} status=${r.status}\n`, { flag: 'a' });
      } catch (e) {
        fs.writeFileSync(path.join(ROOT, 'data', 'stopnames-errors.log'), `${id} ERR ${e.message}\n`, { flag: 'a' });
      }
      done++;
      if (done % 100 === 0) {
        save(cache);
        process.stdout.write(`  ${done}/${todo.length}\n`);
      }
      await new Promise((res) => setTimeout(res, 60));
    }
  });
  await Promise.all(workers);
  save(cache);

  for (const [id, v] of Object.entries(cache)) idx.stops[id] = { n: v.n, p: v.p };
  fs.writeFileSync(IDX, JSON.stringify(idx));
  console.log(`完成：站名缓存 ${Object.keys(cache).length} 条，index.json 站点 ${Object.keys(idx.stops).length} 个`);

  function save(obj) {
    fs.writeFileSync(NAMES + '.tmp', JSON.stringify(obj));
    fs.renameSync(NAMES + '.tmp', NAMES);
  }
})();
