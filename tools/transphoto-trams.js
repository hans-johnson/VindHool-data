'use strict';
/**
 * 有轨电车 → transphoto（zone01 不收电车）
 *
 * 实测路径（匿名可读，无需登录）：
 *   安特卫普电车系统： https://transphoto.org/list.php?cid=297&t=1
 *   海岸轻轨(Kusttram)： https://transphoto.org/list.php?did=1165
 *   清单表格用 lib/fleet.parseRows 解析（n=车号, g=车牌, cs=车型/公司, ds=备注）。
 *   按「系统页 + 车号精确匹配」取记录，不做全站搜索（该站搜索需登录）。
 *
 * 用法：
 *   node tools/transphoto-trams.js            # 抓清单 → data/cache/transphoto/tram-map.json
 *   node tools/transphoto-trams.js --merge    # 把结果合并进 data/zone01-fleet.json（只填空值）
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('../lib/http');
const { parseRows } = require('../lib/fleet');

const ROOT = path.join(__dirname, '..');
const CACHE_DIR = path.join(ROOT, 'data', 'cache', 'transphoto');
const MAP_FILE = path.join(CACHE_DIR, 'tram-map.json');
const STATS_FILE = path.join(CACHE_DIR, '_stats.json');
const FLEET_OUT = path.join(ROOT, 'data', 'zone01-fleet.json');
const RATE = 3000; // transphoto 限速更严，沿用 build-fleet 的 3 秒

const SYSTEMS = [
  { key: 'antwerpen', name: 'De Lijn (Antwerpen) tram', base: 'https://transphoto.org/list.php?cid=297&t=1' },
  { key: 'kusttram', name: 'De Lijn (Kusttram)', base: 'https://transphoto.org/list.php?did=1165' },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastReqAt = 0;
let reqCount = 0;

async function fetchHtml(url, cacheFile) {
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (c.text && c.text.length > 2000) return c.text;
  } catch (e) { /* 未缓存 */ }
  const wait = RATE - (Date.now() - lastReqAt);
  if (wait > 0) await sleep(wait);
  lastReqAt = Date.now();
  reqCount++;
  const r = await getText(url, { timeout: 120000 });
  if (r.status !== 200 || r.text.length < 2000) throw new Error(`HTTP ${r.status} / ${r.text.length}b`);
  fs.writeFileSync(cacheFile, JSON.stringify({ url, at: new Date().toISOString(), text: r.text }));
  return r.text;
}

(async () => {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  if (process.argv.includes('--merge')) {
    const map = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8'));
    const db = JSON.parse(fs.readFileSync(FLEET_OUT, 'utf8'));
    const fleet = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'fleet.json'), 'utf8')).vehicles;
    const modes = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'model-modes.json'), 'utf8'));
    const isTram = (name) => {
      const nm = String(name || '').trim();
      if (modes[nm] === 'tram') return true;
      if (modes[nm] === 'bus') return false;
      return /(urbos|hermelijn|albatros|pcc|cgta|flexity|t2000|bombardier|siemens|motor car|tram|моторн|вагон|трамвай)/i.test(nm);
    };
    let filled = 0;
    let missed = 0;
    const missedList = [];
    for (const [no, arr] of Object.entries(fleet)) {
      if (!isTram((arr[0] || {}).model || '')) continue;
      if (db[no]) continue; // zone01 已有记录（理论上电车不会有），以 zone01 为准
      const rec = map.records[no];
      if (!rec) { missed++; missedList.push(no); continue; }
      db[no] = {
        zhid: '',
        plate: rec.plate || '',
        body: rec.model || '',
        chassis: '',
        operator: rec.facility || rec.system || '',
        opNo: '',
        from: '',
        to: '',
        url: rec.url || '',
        src: 'transphoto',
      };
      filled++;
    }
    fs.writeFileSync(FLEET_OUT, JSON.stringify(db));
    fs.writeFileSync(path.join(CACHE_DIR, '_merge-stats.json'), JSON.stringify({
      at: new Date().toISOString(), filled, missed, missedList,
    }, null, 1));
    console.log(`合并完成：transphoto 填空 ${filled} 台，仍无车型 ${missed} 台；输出 ${path.relative(ROOT, FLEET_OUT)}`);
    return;
  }

  const records = {};
  const bySystem = {};
  for (const s of SYSTEMS) {
    let st = 0;
    let total = 0;
    for (let page = 0; page < 30; page++) {
      const url = st ? `${s.base}&st=${st}` : s.base;
      const html = await fetchHtml(url, path.join(CACHE_DIR, `${s.key}_${st}.json`));
      const rows = parseRows(html, 'transphoto');
      total += rows.length;
      for (const r of rows) {
        /* 同一车号在多个系统里重复时，先到先得（安特卫普优先） */
        if (!records[r.no]) records[r.no] = { ...r, system: s.name };
      }
      const nexts = [...html.matchAll(/href="[^"]*&(?:amp;)?st=(\d+)"/g)].map((m) => Number(m[1])).filter((n) => n > st);
      const next = nexts.length ? Math.min(...nexts) : 0;
      console.log(`  ${s.key} st=${st}: ${rows.length} 行，累计 ${total}`);
      if (!rows.length || !next) break;
      st = next;
    }
    bySystem[s.key] = total;
  }

  fs.writeFileSync(MAP_FILE, JSON.stringify({ builtAt: new Date().toISOString(), bySystem, records }));
  const fleet = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'fleet.json'), 'utf8')).vehicles;
  const tramNos = Object.keys(fleet); // 由 --merge 阶段按 null 值判定，这里只统计覆盖
  let cov = 0;
  for (const no of tramNos) if (records[no]) cov++;
  fs.writeFileSync(STATS_FILE, JSON.stringify({
    builtAt: new Date().toISOString(),
    bySystem,
    transphotoRows: Object.keys(records).length,
    fleetNumbersCovered: cov,
    requests: reqCount,
    rateMs: RATE,
  }, null, 1));
  console.log(`transphoto 清单完成：${Object.keys(records).length} 个车号，覆盖车队库 ${cov}/${tramNos.length}，请求 ${reqCount} 次`);
})();
