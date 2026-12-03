#!/usr/bin/env node
/**
 * fotobus-scrape.mjs — 从 fotobus.msk.ru 的「车场(depot)明细页」抽取
 *   De Lijn 6 位车号 ↔ 车牌 ↔ 车型  映射，归一化为本库写法后，
 *   与 data/zone01-fleet.json 交叉，输出「未在册」新条目 / 「可补车型」条目。
 *
 * 用法：
 *   node tools/fotobus-scrape.mjs <depotId> [depotId...] [--merge] [--file depots.txt]
 *
 * 说明：
 *   - depot 明细页是服务端直出 HTML 表格（curl 可直接抓），无需浏览器。
 *   - 仅个别车场（如 Cars Lux=5685）覆盖 De Lijn 巴士；电车需另走 transphoto（见 import）。
 *   - 车型写法严格对齐本库（tools/fotobus-scrape 的 normalizeBody）：
 *       Van Hool / MB / VDL / IVECO / Jonckheere / MAN / VOLVO / SCANIA / SIEMENS ...
 *       去掉 New / (...) / Facelift 等修饰；Hybrid→H、Electric→E、保留 G/CNG/LE/K 尾缀。
 *
 * 输出（默认不改动库，便于人工复核）：
 *   _verify/fotobus-new.json       —— 库里没有的 6 位车号，可直接合并
 *   _verify/fotobus-enrich.json   —— 库里已有该号但车型为空，可补车型
 *   --merge 时直接写入 data/zone01-fleet.json（先自动备份）。
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const DB_PATH = resolve(ROOT, 'data/zone01-fleet.json');
const OUT_DIR = resolve(ROOT, '_verify');

const MAKE_MAP = {
  'van hool': 'Van Hool', 'vanhool': 'Van Hool',
  'mercedes': 'MB', 'mercedes-benz': 'MB', 'mercedes benz': 'MB', 'mb': 'MB',
  'volvo': 'VOLVO',
  'scania': 'SCANIA',
  'vdl': 'VDL', 'iveco': 'IVECO', 'man': 'MAN', 'jonckheere': 'Jonckheere',
  'siemens': 'SIEMENS', 'caf': 'CAF', 'byd': 'BYD', 'solaris': 'Solaris',
  'bombardier': 'BBD', 'bbd': 'BBD', 'irizar': 'IRIZAR', 'irisbus': 'Irisbus',
  'setra': 'Setra', 'neoplan': 'Neoplan', 'higer': 'HIGER', 'yutong': 'Yutong',
  'heuliez': 'Heuliez', 'karsan': 'Karsan', 'otokar': 'Otokar', 'ebusco': 'Ebusco',
  'renault': 'Renault', 'berkhof': 'Berkhof', 'hainje': 'Hainje', 'ragheno': 'Ragheno',
  'construcciones': 'CAF', 'pcch': 'PCC',
};

const TOKEN_FIX = {
  'hybrid': 'H', 'electric': 'E', 'facelift': '', 'fl': '',
  'new': '', 'новый': '', 'new ': '',
};

/** 把各站乱写的车型归一成本库风格 */
export function normalizeBody(raw) {
  if (!raw) return '';
  let s = String(raw).replace(/\s*\([^)]*\)/g, ' ');      // 去括号
  s = s.replace(/[№#]/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  let tokens = s.split(' ').filter(Boolean);
  if (!tokens.length) return '';
  const first = tokens[0].toLowerCase();
  if (MAKE_MAP[first]) tokens[0] = MAKE_MAP[first];
  // 处理修饰词（New/Hybrid/...），并保留有意义尾缀（G/CNG/LE/K/H/E）
  const out = [];
  for (const t of tokens) {
    const low = t.toLowerCase();
    if (low in TOKEN_FIX) {
      const rep = TOKEN_FIX[low];
      if (rep) out.push(rep);
      continue;
    }
    out.push(t);
  }
  let body = out.join(' ').replace(/\s+/g, ' ').trim();
  // 收尾清理：连续空格、行首尾空格
  body = body.replace(/\s+/g, ' ').trim();
  return body;
}

/** 你 XLSX「简称」列沉淀下来的车型全名→简称 正典表（data/abbr-map.json，176 条），
 *  由 tools/_diff-editable.js 从 fleet-editable.xlsx 抽取生成。新车的 abbr 优先查这张表，
 *  保证自动导入的简称和你手改的风格一致（举一反三：VH/A360/Uwy/Xwy/v79/SU/MGT6/CAF/BBD…）。 */
let ABBR_MAP = {};
try { ABBR_MAP = JSON.parse(readFileSync(resolve(ROOT, 'data/abbr-map.json'), 'utf8')); } catch { /* 表不存在则用推导 */ }

/** 从车型派生短 abbr（如 SIEMENS MGT6-1-1 → MGT6，Van Hool A330 → A330，Van Hool A360 → A360） */
export function deriveAbbr(body) {
  if (!body) return '';
  if (ABBR_MAP[body]) return ABBR_MAP[body];   // 优先用你定的简称
  const s = body.trim();
  let rest = s.startsWith('Van Hool ') ? s.slice('Van Hool '.length)
    : s.split(/\s+/).slice(1).join(' ');
  if (!rest) rest = s;
  return rest.split(/[-\s]/)[0] || rest;
}

/** 从一行备注里抠 De Lijn 车号（优先 №xxxxxx，其次 De Lijn 后数字） */
function extractDLNo(note) {
  if (!note) return null;
  let m = note.match(/[№#]\s*(\d{4,6})/);
  if (m) return m[1];
  m = note.match(/De\s*Lijn[^\d]*(\d{4,6})/i);
  if (m) return m[1];
  m = note.match(/\b(\d{6})\b/);   // 兜底：6 位号
  if (m) return m[1];
  return null;
}

function clean(cell) {
  return cell.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

/** 解析一个 depot 明细页 HTML → 车辆数组 */
export function parseDepot(html, depotId) {
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/g;
  let m;
  while ((m = trRe.exec(html))) {
    const b = m[1];
    const cells = {};
    const cellRe = /class="([a-z]+)"[^>]*>([\s\S]*?)<\/td>/g;
    let c;
    while ((c = cellRe.exec(b))) cells[c[1]] = (cells[c[1]] || '') + '\u0001' + c[2];
    if (!('n' in cells) && !('g' in cells)) continue;
    const get = (k) => (cells[k] ? clean(cells[k].split('\u0001').filter(Boolean).join(' ')) : '');
    const depotNo = get('n');
    const plate = get('g');
    const csAll = (b.match(/class="cs"[^>]*>([\s\S]*?)<\/td>/g) || [])
      .map((x) => clean(x.replace(/class="cs"[^>]*>/, '').replace(/<\/td>$/, '')));
    const model = csAll[0] || '';
    const note = get('ds');
    const vid = (b.match(/\/vehicle\/(\d+)\//) || [])[1] || '';
    const dl = extractDLNo(note);
    if (!dl) continue;            // 只收 De Lijn 车号
    rows.push({
      dl, plate, model: normalizeBody(model),
      chassis: csAll[1] || '', note,
      url: vid ? `https://fotobus.msk.ru/vehicle/${vid}/` : `https://fotobus.msk.ru/depot/${depotId}`,
      depotId,
    });
  }
  return rows;
}

async function fetchDepot(id) {
  const url = `https://fotobus.msk.ru/depot/${encodeURIComponent(id)}`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; delijn-update/1.0)' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for depot ${id}`);
  return res.text();
}

async function main() {
  const args = process.argv.slice(2);
  let merge = false;
  let file = null;
  const ids = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--merge') merge = true;
    else if (args[i] === '--file') file = args[++i];
    else ids.push(args[i]);
  }
  if (file && existsSync(file)) {
    for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (/^\d+$/.test(t)) ids.push(t);
    }
  }
  if (!ids.length) {
    console.error('用法: node tools/fotobus-scrape.mjs <depotId> [depotId...] [--merge] [--file depots.txt]');
    process.exit(1);
  }

  const db = JSON.parse(readFileSync(DB_PATH, 'utf8'));
  const all = [];
  for (const id of ids) {
    try {
      const html = await fetchDepot(id);
      const rows = parseDepot(html, id);
      console.log(`depot ${id}: ${rows.length} 辆 De Lijn 车`);
      all.push(...rows);
    } catch (e) {
      console.error(`depot ${id} 抓取失败: ${e.message}`);
    }
  }

  const seen = new Set();
  const unique = [];
  for (const r of all) {
    if (seen.has(r.dl)) continue;
    seen.add(r.dl);
    unique.push(r);
  }

  const fresh = [];
  const enrich = [];
  for (const r of unique) {
    const rec = db[r.dl];
    if (!rec) {
      fresh.push(r);
    } else if (!rec.body || !rec.body.trim()) {
      enrich.push(r);
    }
  }

  if (!existsSync(OUT_DIR)) mkdirSync(OUT_DIR, { recursive: true });
  const newOut = {};
  for (const r of fresh) {
    // 注意：公交条目刻意不写 src 字段——build-web.js 把「非空且非 transphoto 的 src」排除在公交内联之外，
    // 写了 src:'fotobus' 反而会让这些车进不了 app。来源溯源用 url(车场/车辆页) 保留即可。
    newOut[r.dl] = {
      zhid: '', plate: r.plate || '', body: r.model, chassis: r.chassis || '',
      operator: 'De Lijn', opNo: '', from: '', to: '', url: r.url,
      abbr: deriveAbbr(r.model),
    };
  }
  const enrichOut = enrich.map((r) => ({ dl: r.dl, body: r.model, url: r.url, plate: r.plate }));

  writeFileSync(resolve(OUT_DIR, 'fotobus-new.json'), JSON.stringify(newOut, null, 1));
  writeFileSync(resolve(OUT_DIR, 'fotobus-enrich.json'), JSON.stringify(enrichOut, null, 1));

  console.log(`\n=== 交叉结果 ===`);
  console.log(`depot 总车数(去重): ${unique.length}`);
  console.log(`  新(库无此号): ${fresh.length}`);
  console.log(`  补(库有号但车型空): ${enrich.length}`);
  console.log(`  已存在且齐: ${unique.length - fresh.length - enrich.length}`);
  console.log(`\n新条目已写入 _verify/fotobus-new.json`);
  console.log(`可补车型已写入 _verify/fotobus-enrich.json`);

  if (merge && fresh.length) {
    const bak = DB_PATH + '.bak-fotobus-' + Date.now();
    copyFileSync(DB_PATH, bak);
    for (const r of fresh) db[r.dl] = newOut[r.dl];
    writeFileSync(DB_PATH, JSON.stringify(db, null, 0));
    console.log(`\n已合并 ${fresh.length} 条到 ${DB_PATH}（备份: ${bak}）`);
  } else if (merge) {
    console.log('\n--merge 指定但无新条目可合并。');
  } else {
    console.log('\n（未用 --merge，库未改动。复核后加 --merge 再跑一次即可写入。）');
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
