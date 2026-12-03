#!/usr/bin/env node
/**
 * 荷兰实时数据取数脚本 —— TrackViewer 公开 API（treinen.pointiful.com / trackviewer.app）
 * 免注册、免 key。把结果落到 data/nl-live/ 下，供前端或二次加工使用。
 *
 * 用法（在项目根目录）：
 *   node tools/nl-trackviewer.mjs vehicles               # 全国公交/电车/地铁（~1MB，可能慢到 90s）
 *   node tools/nl-trackviewer.mjs vehicles GVB           # 只要某运营商，快很多
 *   node tools/nl-trackviewer.mjs vehicles DELIJN        # De Lijn（147 辆，但无 GPS 坐标）
 *   node tools/nl-trackviewer.mjs trains                 # 全国列车（小、快）
 *   node tools/nl-trackviewer.mjs operators              # 运营商代码表
 *   node tools/nl-trackviewer.mjs all                    #  operators + trains + vehicles（vehicles 全量）
 *   node tools/nl-trackviewer.mjs health                 # 管线健康度
 *   node tools/nl-trackviewer.mjs summary                # 只打印摘要，不落盘
 *
 * 注意：
 *  - 坐标已是 WGS84 经纬度，可直接上图，无需 RD New 投影。
 *  - punctuality / delay_seconds 单位是秒（正=晚点，负=提前）。
 *  - 过滤参数用 data_owner_code 真名（DELIJN / TEC / GVB …）；不要用 operators 表里的分组名 OPENOV（会返回 0）。
 *  - De Lijn 有班次数据（~147 辆）但坐标全为 null——BISON KV6 不含其 GPS，只有站点/线路/准点。
 *  - 这是别人的免费公共服务、无 SLA：请开 gzip（fetch 默认处理），别高频轮询。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'data', 'nl-live');
const BASE = 'https://trackviewer.app/api/v1';
const UA = 'vindhool-nl-fetch/1.0 (+research)';

const arg = (process.argv[2] || 'summary').toLowerCase();
const operator = process.argv[3] ? process.argv[3].toUpperCase() : null;

async function get(p) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 150000); // 全量 vehicles 很慢
  try {
    const r = await fetch(BASE + p, {
      headers: { 'User-Agent': UA, 'Accept-Encoding': 'gzip' },
      signal: ctl.signal,
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} ${p}`);
    return await r.json();
  } finally {
    clearTimeout(timer);
  }
}

function save(name, obj) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const file = path.join(OUT_DIR, name + '.json');
  fs.writeFileSync(file, JSON.stringify(obj));
  const kb = (fs.statSync(file).size / 1024).toFixed(0);
  console.log(`  ✓ ${path.relative(ROOT, file)}  (${kb} KB)`);
}

function stamp() {
  return new Date().toLocaleString('sv-SE');
}

async function doVehicles(write = true) {
  const q = operator ? `?operator=${encodeURIComponent(operator)}` : '';
  console.log(`[${stamp()}] 拉取车辆${operator ? ` / ${operator}` : '（全量）'} ...`);
  const d = await get('/vehicles' + q);
  const rows = d.vehicles || [];
  const withGps = rows.filter((v) => v.latitude != null && v.longitude != null).length;
  const byOp = {};
  for (const v of rows) byOp[v.data_owner_code] = (byOp[v.data_owner_code] || 0) + 1;
  console.log(`  在途 ${d.count} 辆（有坐标 ${withGps}）· 运营商分布: ${JSON.stringify(byOp)}`);
  if (write) save(`vehicles${operator ? '-' + operator.toLowerCase() : ''}`, d);
  return d;
}

async function doTrains(write = true) {
  console.log(`[${stamp()}] 拉取列车 ...`);
  const d = await get('/trains');
  const rows = d.trains || [];
  const byOp = {};
  for (const t of rows) byOp[t.operator || '(null)'] = (byOp[t.operator || '(null)'] || 0) + 1;
  const delayed = rows.filter((t) => (t.delay_seconds || 0) >= 180).length;
  console.log(`  列车 ${d.count} 列 · 运营商: ${JSON.stringify(byOp)} · 晚点≥3分 ${delayed} 列`);
  if (write) save('trains', d);
  return d;
}

async function doOperators(write = true) {
  const d = await get('/operators');
  console.log('  运营商: ' + (d.operators || []).map((o) => `${o.code}=${o.name}`).join(' | '));
  if (write) save('operators', d);
  return d;
}

async function main() {
  console.log('TrackViewer 取数 · ' + BASE);
  let ok = true;
  try {
    if (arg === 'vehicles') await doVehicles();
    else if (arg === 'trains') await doTrains();
    else if (arg === 'operators') await doOperators();
    else if (arg === 'health') {
      const d = await get('/health');
      console.log('  health: ' + JSON.stringify(d));
      save('health', d);
    } else if (arg === 'summary') {
      await doVehicles(false);
      await doTrains(false);
      await doOperators(false);
    } else if (arg === 'all') {
      await doOperators();
      await doTrains();
      await doVehicles();
    } else {
      console.error('未知参数：' + arg);
      console.error('可用：vehicles [运营商] | trains | operators | health | summary | all');
      ok = false;
    }
  } catch (e) {
    console.error('✗ 失败：' + e.message);
    ok = false;
  }
  process.exitCode = ok ? 0 : 1;
}

main();
