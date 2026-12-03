#!/usr/bin/env node
/**
 * build-zh-geo.mjs — 生成 De Lijn 离线中文地名索引 data/zh-geo.json
 *
 * 数据来源（构建期，一次拉取后缓存在 data/cache/，之后可完全离线重跑）：
 *   - Wikidata 比利时市镇（Q493522）
 *   - Wikidata 火车站 / 地铁站 / 电车站 / 公交站（Q55488 / Q928830 / Q2175765 / Q953806）
 *     限定在比利时及荷德法边境包围盒内，且必须有中文标签
 *   - Wikidata 补充地点（data/index.json 里出现、但市镇查询未命中的边境地名）
 *   - 本地 data/index.json（19,089 个 De Lijn 站点，用于挂站点 id 与覆盖率统计）
 *
 * 用法：
 *   node tools/build-zh-geo.mjs                 构建索引（优先用 data/cache 缓存）
 *   node tools/build-zh-geo.mjs --refresh       忽略缓存，重新拉取 Wikidata
 *   node tools/build-zh-geo.mjs --test          构建后跑内置样例查询
 *   node tools/build-zh-geo.mjs --print-matcher 只打印可内嵌网页的匹配器 JS
 *
 * 网络：默认直连 query.wikidata.org；若本机需要代理，设置环境变量后重试：
 *   PowerShell:  $env:ZH_GEO_PROXY="socks5h://127.0.0.1:10808"; node tools/build-zh-geo.mjs --refresh
 * 只新增/修改 data/zh-geo.json、tools/build-zh-geo.mjs、data/cache/*。
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = path.join(ROOT, 'data');
const CACHE_DIR = path.join(DATA_DIR, 'cache');
const OUT_FILE = path.join(DATA_DIR, 'zh-geo.json');
const CITY_OUT_FILE = path.join(DATA_DIR, 'city-zh.json');
const INDEX_FILE = path.join(DATA_DIR, 'index.json');
const UA = 'delijn-zh-geo-builder/1.1 (offline index for De Lijn single-page app)';
const ENDPOINT = 'https://query.wikidata.org/sparql?format=json';

const ARGS = new Set(process.argv.slice(2));

/* ------------------------------------------------------------------ *
 * 1. Wikidata 查询
 * ------------------------------------------------------------------ */

const Q_MUNI = `
SELECT ?item ?zh ?zhh ?zht ?nl ?fr ?en ?mul ?lat ?lon WHERE {
  ?item wdt:P31 wd:Q493522 .
  OPTIONAL { ?item rdfs:label ?zh  FILTER(LANG(?zh)="zh") }
  OPTIONAL { ?item rdfs:label ?zhh FILTER(LANG(?zhh)="zh-hans") }
  OPTIONAL { ?item rdfs:label ?zht FILTER(LANG(?zht)="zh-hant") }
  OPTIONAL { ?item rdfs:label ?nl  FILTER(LANG(?nl)="nl") }
  OPTIONAL { ?item rdfs:label ?fr  FILTER(LANG(?fr)="fr") }
  OPTIONAL { ?item rdfs:label ?en  FILTER(LANG(?en)="en") }
  OPTIONAL { ?item rdfs:label ?mul FILTER(LANG(?mul)="mul") }
  OPTIONAL {
    ?item p:P625 ?st .
    ?st psv:P625 ?node .
    ?node wikibase:geoLatitude ?lat ;
          wikibase:geoLongitude ?lon .
  }
}
LIMIT 1500`;

const Q_STATIONS = `
SELECT ?item ?cls ?zh ?nl ?fr ?en ?lat ?lon WHERE {
  VALUES ?cls { wd:Q55488 wd:Q928830 wd:Q2175765 wd:Q953806 }
  ?item wdt:P31 ?cls .
  ?item rdfs:label ?zh FILTER(LANG(?zh)="zh")
  ?item p:P625 ?st .
  ?st psv:P625 ?node .
  ?node wikibase:geoLatitude ?lat ;
        wikibase:geoLongitude ?lon .
  FILTER(?lat >= 49.35 && ?lat <= 51.65 && ?lon >= 2.35 && ?lon <= 6.65)
  OPTIONAL { ?item rdfs:label ?nl FILTER(LANG(?nl)="nl") }
  OPTIONAL { ?item rdfs:label ?fr FILTER(LANG(?fr)="fr") }
  OPTIONAL { ?item rdfs:label ?en FILTER(LANG(?en)="en") }
}
LIMIT 4000`;

function qPlaces(names) {
  const values = names.map((n) => `"${n.replace(/"/g, '')}"@nl`).join(' ');
  return `
SELECT ?item ?l ?zh ?zhh ?zht ?nl ?fr ?en ?mul ?lat ?lon WHERE {
  VALUES ?l { ${values} }
  ?item rdfs:label ?l .
  ?item p:P625 ?st .
  ?st psv:P625 ?node .
  ?node wikibase:geoLatitude ?lat ;
        wikibase:geoLongitude ?lon .
  FILTER(?lat >= 49.35 && ?lat <= 51.85 && ?lon >= 2.35 && ?lon <= 6.65)
  OPTIONAL { ?item rdfs:label ?zh  FILTER(LANG(?zh)="zh") }
  OPTIONAL { ?item rdfs:label ?zhh FILTER(LANG(?zhh)="zh-hans") }
  OPTIONAL { ?item rdfs:label ?zht FILTER(LANG(?zht)="zh-hant") }
  OPTIONAL { ?item rdfs:label ?nl  FILTER(LANG(?nl)="nl") }
  OPTIONAL { ?item rdfs:label ?fr  FILTER(LANG(?fr)="fr") }
  OPTIONAL { ?item rdfs:label ?en  FILTER(LANG(?en)="en") }
  OPTIONAL { ?item rdfs:label ?mul FILTER(LANG(?mul)="mul") }
}
LIMIT 200`;
}

function readCache(name) {
  const file = path.join(CACHE_DIR, `wd-${name}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && j.results && Array.isArray(j.results.bindings)) return j;
    console.warn(`[cache] ${name} 内容不是有效的 SPARQL JSON，改为重新拉取`);
  } catch (e) {
    console.warn(`[cache] ${name} 解析失败（${e.message}），改为重新拉取`);
  }
  return null;
}

function writeCache(name, json) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.writeFileSync(path.join(CACHE_DIR, `wd-${name}.json`), JSON.stringify(json));
}

async function liveSparql(name, query) {
  let directErr = null;
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: {
        'User-Agent': UA,
        Accept: 'application/sparql-results+json',
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'query=' + encodeURIComponent(query),
      signal: AbortSignal.timeout(150000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    if (!j.results) throw new Error('响应缺少 results');
    return j;
  } catch (err) {
    directErr = err;
  }

  const proxy = process.env.ZH_GEO_PROXY;
  if (!proxy) throw directErr;
  console.warn(`[fetch] ${name}: 直连失败（${directErr.message}），改走代理 ${proxy}`);
  const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const args = [
    '-sS', '-m', '180', '--proxy', proxy,
    '-H', `User-Agent: ${UA}`,
    '-H', 'Accept: application/sparql-results+json',
    '--data-urlencode', 'query@-',
    ENDPOINT,
  ];
  const r = spawnSync(curl, args, { input: query, encoding: 'utf8', maxBuffer: 200 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`curl 退出码 ${r.status}: ${(r.stderr || '').slice(0, 300)}`);
  let j;
  try {
    j = JSON.parse(r.stdout);
  } catch (e) {
    throw new Error(`代理返回的不是 JSON：${(r.stdout || '').slice(0, 200)}`);
  }
  if (!j.results) throw new Error('代理响应缺少 results');
  return j;
}

async function sparql(name, query, refresh) {
  if (!refresh) {
    const cached = readCache(name);
    if (cached) return cached;
  }
  const j = await liveSparql(name, query);
  writeCache(name, j);
  console.log(`[fetch] ${name}: 已拉取 ${j.results.bindings.length} 行并写入缓存`);
  return j;
}

/* ------------------------------------------------------------------ *
 * 2. 文本归一化与别名
 * ------------------------------------------------------------------ */

const ZH_SUFFIXES = ['中央车站', '中央站', '火车站', '地铁站', '轻轨站', '电车站', '车站', '总站', '站'];
const LAT_PREFIXES = ['station', 'garede', 'gare', 'halte', 'stop', 'bahnhof'];
const LAT_SUFFIXES = ['railwaystation', 'trainstation', 'station', 'gare', 'halte', 'bahnhof', 'hbf'];

const ACCENTS = {
  à: 'a', á: 'a', â: 'a', ã: 'a', ä: 'a', å: 'a',
  è: 'e', é: 'e', ê: 'e', ë: 'e',
  ì: 'i', í: 'i', î: 'i', ï: 'i',
  ò: 'o', ó: 'o', ô: 'o', õ: 'o', ö: 'o', ø: 'o',
  ù: 'u', ú: 'u', û: 'u', ü: 'u',
  ý: 'y', ÿ: 'y', ç: 'c', ñ: 'n', ß: 'ss', æ: 'ae', œ: 'oe',
};

function cleanRaw(s) {
  return String(s == null ? '' : s).replace(/[（(][^）)]*[）)]/g, '').trim();
}

function foldAccents(s) {
  return s.replace(/[àáâãäåèéêëìíîïòóôõöøùúûüýÿçñßæœ]/g, (c) => ACCENTS[c] || c);
}

function normalize(s) {
  if (s == null) return '';
  let t = String(s);
  try {
    t = t.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  } catch (e) { /* 老环境无 normalize */ }
  t = foldAccents(t);
  t = t.replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0));
  t = t.replace(/\u3000/g, ' ');
  t = t.toLowerCase();
  return t.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

function stripZh(s) {
  let t = s;
  let changed = true;
  while (changed) {
    changed = false;
    for (const suf of ZH_SUFFIXES) {
      if (t.length > suf.length && t.slice(-suf.length) === suf) {
        t = t.slice(0, -suf.length);
        changed = true;
        break;
      }
    }
  }
  if (t.length >= 3 && t.slice(-1) === '市') t = t.slice(0, -1);
  return t;
}

function stripLatin(s) {
  let t = s;
  for (const pre of LAT_PREFIXES) {
    if (t.length > pre.length + 2 && t.startsWith(pre)) {
      t = t.slice(pre.length);
      break;
    }
  }
  for (const suf of LAT_SUFFIXES) {
    if (t.length > suf.length + 2 && t.endsWith(suf)) {
      t = t.slice(0, -suf.length);
      break;
    }
  }
  return t;
}

function addAliases(set, raw) {
  const base = normalize(cleanRaw(raw));
  if (!base || base.length < 2) return;
  set.add(base);
  if (/[\u4e00-\u9fff]/.test(base)) {
    const s = stripZh(base);
    if (s.length >= 2) {
      set.add(s);
      if (s.length >= 3 && s.slice(-1) === '斯') set.add(s.slice(0, -1));
    }
    if (base.endsWith('市') && base.length >= 3) set.add(base.slice(0, -1));
  } else {
    const s = stripLatin(base);
    if (s.length >= 2) set.add(s);
    const s2 = stripLatin(s);
    if (s2.length >= 2) set.add(s2);
  }
}

function isLatinOnly(s) {
  return /^[a-z0-9]+$/.test(s);
}

function stopCore(name) {
  const cleaned = String(name == null ? '' : name)
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/perron\s*[0-9]+/gi, '');
  return stripLatin(normalize(cleaned));
}

/* ------------------------------------------------------------------ *
 * 3. 构建条目
 * ------------------------------------------------------------------ */

function rowsOf(json) {
  return (json && json.results && json.results.bindings) || [];
}

function v(row, key) {
  return row[key] && row[key].value != null ? String(row[key].value) : '';
}

function qid(uri) {
  return uri ? uri.split('/').pop() : '';
}

function round5(n) {
  const x = Number(n);
  return Number.isFinite(x) ? Math.round(x * 1e5) / 1e5 : null;
}

function makeEntry(opts) {
  const zh = cleanRaw(opts.zh || opts.zhh || opts.zht);
  if (!zh) return null;
  const lat = round5(opts.lat);
  const lon = round5(opts.lon);
  if (lat == null || lon == null) return null;
  const nl = cleanRaw(opts.nl || opts.mul);
  const fr = cleanRaw(opts.fr);
  const en = cleanRaw(opts.en);
  const e = { z: zh, t: opts.type, a: lat, o: lon, w: opts.wd, l: [] };
  if (nl) e.n = nl;
  if (fr) e.f = fr;
  const alias = new Set();
  [opts.zh, opts.zhh, opts.zht, opts.nl, opts.fr, opts.en, opts.mul].forEach((x) => addAliases(alias, x));
  e.l = Array.from(alias).sort((a, b) => a.length - b.length);
  return e;
}

function dedupeEntries(entries) {
  const byWd = new Map();
  for (const e of entries) {
    if (!e) continue;
    const key = e.w || `local:${e.z}`;
    if (!byWd.has(key)) byWd.set(key, e);
  }
  const list = Array.from(byWd.values());
  const out = [];
  for (const e of list) {
    let merged = false;
    for (const o of out) {
      if (o.t !== e.t || o.z !== e.z) continue;
      if (haversine(e.a, e.o, o.a, o.o) <= 3000) {
        const set = new Set(o.l.concat(e.l));
        o.l = Array.from(set).sort((a, b) => a.length - b.length);
        if (!o.n && e.n) o.n = e.n;
        if (!o.f && e.f) o.f = e.f;
        if (!o.s && e.s) o.s = e.s;
        merged = true;
        break;
      }
    }
    if (!merged) out.push(e);
  }
  return out;
}

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const p = Math.PI / 180;
  const dLat = (lat2 - lat1) * p;
  const dLon = (lon2 - lon1) * p;
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1 * p) * Math.cos(lat2 * p) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

/* ------------------------------------------------------------------ *
 * 4. 主流程
 * ------------------------------------------------------------------ */

async function build() {
  const refresh = ARGS.has('--refresh');
  const index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  const stopIds = Object.keys(index.stops || {});
  const stops = index.stops || {};

  const muni = rowsOf(await sparql('muni', Q_MUNI, refresh));
  const stations = rowsOf(await sparql('stations', Q_STATIONS, refresh));

  const entries = [];
  const cityLabelMap = new Map();
  const cityEntries = [];

  // 4.1 市镇 → city 条目
  for (const r of muni) {
    const e = makeEntry({
      zh: v(r, 'zh'), zhh: v(r, 'zhh'), zht: v(r, 'zht'),
      nl: v(r, 'nl'), fr: v(r, 'fr'), en: v(r, 'en'), mul: v(r, 'mul'),
      lat: v(r, 'lat'), lon: v(r, 'lon'), wd: qid(v(r, 'item')), type: 'city',
    });
    if (!e) continue; // 无中文标签的对象跳过
    entries.push(e);
    cityEntries.push({ e, row: r });
    ['nl', 'mul', 'en', 'fr'].forEach((k) => {
      const val = v(r, k);
      if (val) cityLabelMap.set(normalize(val), e);
    });
  }

  // 4.2 站点 → station 条目
  for (const r of stations) {
    const e = makeEntry({
      zh: v(r, 'zh'), zhh: v(r, 'zhh'), zht: v(r, 'zht'),
      nl: v(r, 'nl'), fr: v(r, 'fr'), en: v(r, 'en'), mul: v(r, 'mul'),
      lat: v(r, 'lat'), lon: v(r, 'lon'), wd: qid(v(r, 'item')), type: 'station',
    });
    if (!e) continue;
    entries.push(e);
  }

  // 4.3 data/index.json 中未被市镇覆盖的边境地名 → 再用一次定点查询补 city 条目
  const placeCount = new Map();
  for (const id of stopIds) {
    const p = String(stops[id].p == null ? '' : stops[id].p);
    placeCount.set(p, (placeCount.get(p) || 0) + 1);
  }
  const placeNames = Array.from(placeCount.keys())
    .filter((p) => /^[A-Za-z][A-Za-z .'-]{1,39}$/.test(p) && !cityLabelMap.has(normalize(p)))
    .sort();

  const placeEntries = [];
  const placeMap = new Map();
  if (placeNames.length) {
    const places = rowsOf(await sparql('places', qPlaces(placeNames), refresh));
    // 每个地名取一个带中文标签的条目（优先标签与地名完全一致者）
    for (const name of placeNames) {
      const key = normalize(name);
      const cands = places.filter((r) => ['nl', 'mul', 'en', 'fr', 'l'].some((k) => normalize(v(r, k)) === key));
      const hit = cands.find((r) => v(r, 'zh') || v(r, 'zhh') || v(r, 'zht'));
      if (!hit) continue;
      const e = makeEntry({
        zh: v(hit, 'zh'), zhh: v(hit, 'zhh'), zht: v(hit, 'zht'),
        nl: v(hit, 'nl') || name, fr: v(hit, 'fr'), en: v(hit, 'en'), mul: v(hit, 'mul'),
        lat: v(hit, 'lat'), lon: v(hit, 'lon'), wd: qid(v(hit, 'item')), type: 'city',
      });
      if (!e) continue;
      e.l = Array.from(new Set(e.l.concat([normalize(name)])));
      placeEntries.push(e);
      entries.push(e);
      placeMap.set(normalize(name), e);
    }
  }

  // 4.3b 人工补充：2025 年合并市镇在 Wikidata 暂未建立中文标签；荷/德边境小村也无中文标签。
  //     中文名按组成市镇的中文名拼接/音译，坐标取该 p 下所有站点的质心。
  const MANUAL_CITIES = {
    'Pajottegem': '帕约特海姆',
    'Tessenderlo-Ham': '泰森德洛-哈姆',
    'Beveren-Kruibeke-Zwijndrecht': '贝弗伦-克赖贝克-兹韦恩德雷赫特',
    'Merelbeke-Melle': '梅勒尔贝克-梅勒',
    'Tongeren-Borgloon': '通厄伦-博尔赫隆',
    'Bilzen-Hoeselt': '比尔曾-胡瑟尔特',
    'Nazareth-De Pinte': '拿撒勒-德平特',
    'Reusel': '勒瑟尔',
    'Schaft': '斯哈夫特',
    'Noorbeek': '诺尔贝克',
    'Borsbeek': '博尔斯贝克',
    'Laken': '拉肯',
  };
  const manualMap = new Map();
  for (const p of Object.keys(MANUAL_CITIES)) {
    const key = normalize(p);
    if (cityLabelMap.has(key) || placeMap.has(key) || manualMap.has(key)) continue;
    const ids = stopIds.filter((id) => normalize(String(stops[id].p == null ? '' : stops[id].p)) === key);
    if (!ids.length) continue;
    let lat = 0;
    let lon = 0;
    for (const id of ids) {
      lat += Number(stops[id].lat);
      lon += Number(stops[id].lon);
    }
    const e = {
      z: MANUAL_CITIES[p],
      n: p,
      t: 'city',
      a: round5(lat / ids.length),
      o: round5(lon / ids.length),
      x: 'manual',
      l: [],
    };
    const set = new Set([key]);
    addAliases(set, MANUAL_CITIES[p]);
    addAliases(set, p);
    e.l = Array.from(set).sort((a, b) => a.length - b.length);
    entries.push(e);
    manualMap.set(key, e);
  }

  const all = dedupeEntries(entries);

  // 4.4 站点与 station 条目对齐：站点名归一化后与站点别名完全相等
  const coreMap = new Map();
  for (const id of stopIds) {
    const core = stopCore(stops[id].n);
    if (core.length < 3) continue;
    if (!coreMap.has(core)) coreMap.set(core, []);
    coreMap.get(core).push(id);
  }

  const stationCovered = new Set();
  for (const e of all) {
    if (e.t !== 'station') continue;
    let bestId = null;
    let bestDist = Infinity;
    for (const a of e.l) {
      if (!isLatinOnly(a) || a.length < 3) continue;
      const ids = coreMap.get(a);
      if (!ids) continue;
      for (const id of ids) {
        const s = stops[id];
        const d = haversine(e.a, e.o, s.lat, s.lon);
        if (d <= 2000) stationCovered.add(id);
        if (d < bestDist && d <= 2000) {
          bestDist = d;
          bestId = id;
        }
      }
    }
    if (bestId) e.s = bestId;
  }

  // 4.5 覆盖率统计
  const cityCovered = new Set();
  for (const id of stopIds) {
    const p = String(stops[id].p == null ? '' : stops[id].p);
    const city = cityLabelMap.get(normalize(p)) || placeMap.get(normalize(p)) || manualMap.get(normalize(p));
    if (city) cityCovered.add(id);
  }

  // 4.5b 本地兜底：p 缺失或不是可用城市值（如 "23062"）时，用站名首词反查城市条目。
  //      仅用于覆盖率统计，不新增条目、不改写 index.json。
  const localRule = new Map();
  for (const id of stopIds) {
    if (cityCovered.has(id)) continue;
    const first = normalize(String(stops[id].n == null ? '' : stops[id].n).split(/\s+/)[0]);
    if (!first || !/^[a-z]/.test(first)) continue;
    const city = cityLabelMap.get(first) || placeMap.get(first) || manualMap.get(first);
    if (!city) continue;
    cityCovered.add(id);
    localRule.set(id, { token: first, city: city.z });
  }

  const anyCovered = new Set([...stationCovered, ...cityCovered]);
  const uncovered = stopIds.filter((id) => !anyCovered.has(id));

  const uncoveredPlaces = new Map();
  for (const id of uncovered) {
    const p = String(stops[id].p == null ? '' : stops[id].p) || '(空)';
    const rec = uncoveredPlaces.get(p) || { stops: 0, names: [] };
    rec.stops++;
    if (rec.names.length < 5) rec.names.push(String(stops[id].n || ''));
    uncoveredPlaces.set(p, rec);
  }

  const localRuleStats = new Map();
  for (const [, hit] of localRule) {
    const rec = localRuleStats.get(hit.token) || { token: hit.token, zh: hit.city, stops: 0 };
    rec.stops++;
    localRuleStats.set(hit.token, rec);
  }

  const cats = [
    ['街道/道路', /straat|laan|steenweg|weg|baan|dreef|singel|ring/i],
    ['广场/市场', /plein|markt|plaats/i],
    ['公园/绿地', /park|plantsoen|tuin|bos|groen/i],
    ['学校/教育', /school|hogeschool|universiteit|atheneum|college|academie/i],
    ['医疗', /ziekenhuis|kliniek|medisch|gezondheid/i],
    ['商业/购物', /winkel|shopping|centrum|galerij/i],
    ['工业/园区', /industrie|fabriek|bedrijven|zone|terrein/i],
    ['住宅/社区', /wijk|buurt|dorp|gehucht|hof/i],
    ['交通设施', /station|halte|luchthaven|airport|haven|kaai|brug|tunnel/i],
    ['宗教/公墓', /kerk|begraafplaats|abdij|kapel|moskee/i],
  ];
  const catCount = new Map();
  for (const id of uncovered) {
    const n = String(stops[id].n || '');
    let cat = '其他';
    for (const [name, re] of cats) {
      if (re.test(n)) { cat = name; break; }
    }
    catCount.set(cat, (catCount.get(cat) || 0) + 1);
  }

  const major = ['Antwerpen', 'Gent', 'Leuven', 'Brugge', 'Hasselt', 'Mechelen', 'Oostende', 'Genk', 'Sint-Niklaas', 'Brussel'];
  const majorStats = {};
  for (const name of major) {
    const ids = stopIds.filter((id) => String(stops[id].p || '') === name);
    const covered = ids.filter((id) => anyCovered.has(id)).length;
    majorStats[name] = { stops: ids.length, covered, pct: ids.length ? Math.round((covered / ids.length) * 1000) / 10 : null };
  }

  const entryByType = { city: 0, station: 0, place: 0 };
  for (const e of all) entryByType[e.t] = (entryByType[e.t] || 0) + 1;

  const coverage = {
    totalStops: stopIds.length,
    stationLevel: stationCovered.size,
    stationLevelPct: Math.round((stationCovered.size / stopIds.length) * 10000) / 100,
    cityLevel: cityCovered.size,
    cityLevelPct: Math.round((cityCovered.size / stopIds.length) * 10000) / 100,
    anyLevel: anyCovered.size,
    anyLevelPct: Math.round((anyCovered.size / stopIds.length) * 10000) / 100,
    uncovered: uncovered.length,
    localRule: {
      stops: localRule.size,
      places: Array.from(localRuleStats.values()).sort((a, b) => b.stops - a.stops),
    },
    entriesByType: entryByType,
    majorCities: majorStats,
    uncoveredPlaces: Array.from(uncoveredPlaces.entries())
      .sort((a, b) => b[1].stops - a[1].stops)
      .map(([p, rec]) => ({ p, stops: rec.stops, names: rec.names })),
    uncoveredTypes: Array.from(catCount.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([type, n]) => ({ type, stops: n })),
  };

  // 4.6 城市中文对照表 data/city-zh.json（同一条数据管线）
  //     字段：站点 p（线路行前面的城市由此得出）、线路主场城市、车队 city。
  const cityAliasMap = new Map();
  for (const e of all) {
    if (e.t !== 'city') continue;
    for (const a of e.l) if (!cityAliasMap.has(a)) cityAliasMap.set(a, e);
  }
  const CITY_ZH_EXTRA = {
    Vlaanderen: '佛兰德',
    Limburg: '林堡',
    'West-Vlaanderen': '西佛兰德',
    'Oost-Vlaanderen': '东佛兰德',
    Brussels: '布鲁塞尔',
    Ghent: '根特',
    Lille: '里尔',
    Reusel: '勒瑟尔',
    Schaft: '斯哈夫特',
    Noorbeek: '诺尔贝克',
  };

  const stopCityCount = new Map();
  for (const id of stopIds) {
    const p = String(stops[id].p == null ? '' : stops[id].p);
    stopCityCount.set(p, (stopCityCount.get(p) || 0) + 1);
  }

  const lineCityCount = new Map();
  for (const lid of Object.keys(index.lines || {})) {
    const counts = new Map();
    for (const dir of (index.lines[lid].dirs || [])) {
      for (const sid of (dir.stops || [])) {
        const s = stops[sid];
        const c = s && s.p ? String(s.p) : '';
        if (c) counts.set(c, (counts.get(c) || 0) + 1);
      }
    }
    let best = '';
    let bestN = 0;
    for (const [c, n] of counts) if (n > bestN) { best = c; bestN = n; }
    if (best) lineCityCount.set(best, (lineCityCount.get(best) || 0) + 1);
  }

  const fleetCityCount = new Map();
  try {
    const fleet = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'fleet.json'), 'utf8'));
    for (const key of Object.keys(fleet.vehicles || {})) {
      for (const veh of (fleet.vehicles[key] || [])) {
        const c = Array.isArray(veh) ? veh[5] : veh.city;
        if (c) fleetCityCount.set(String(c), (fleetCityCount.get(String(c)) || 0) + 1);
      }
    }
  } catch (e) {
    console.warn('[city-zh] 未读取 fleet.json，跳过车队城市字段');
  }

  const cityValues = new Set([...stopCityCount.keys(), ...lineCityCount.keys(), ...fleetCityCount.keys()]);
  cityValues.delete('');

  const cityRows = [];
  let matchedValues = 0;
  for (const raw of cityValues) {
    const e = cityAliasMap.get(normalize(raw));
    let zh = '';
    let src = 'none';
    if (e) {
      zh = e.z;
      src = e.x === 'manual' ? 'manual' : 'wikidata';
    } else if (CITY_ZH_EXTRA[raw]) {
      zh = CITY_ZH_EXTRA[raw];
      src = 'manual';
    }
    if (zh) matchedValues++;
    cityRows.push({
      raw,
      zh,
      src,
      stops: stopCityCount.get(raw) || 0,
      lines: lineCityCount.get(raw) || 0,
      fleet: fleetCityCount.get(raw) || 0,
    });
  }
  cityRows.sort((a, b) => (b.stops + b.lines + b.fleet) - (a.stops + a.lines + a.fleet) || (a.raw < b.raw ? -1 : 1));

  const cityOut = {
    _meta: {
      builtAt: new Date().toISOString(),
      source: 'data/index.json（stops.p / 线路主场城市）+ data/fleet.json（city）+ Wikidata 缓存；无中文标签时用人工通行译名',
      keys: {
        zh: '中文名（空字符串表示未匹配）',
        src: '来源：wikidata / manual / none',
        count: '该城市值在三个字段中的总出现次数',
        stops: '站点 p 字段出现次数',
        lines: '作为线路主场城市出现的线路数',
        fleet: '车队 city 字段出现次数',
      },
      fields: {
        stopP: { distinct: stopCityCount.size - (stopCityCount.has('') ? 1 : 0), occurrences: Object.values(index.stops || {}).length, empty: stopCityCount.get('') || 0 },
        lineCity: { distinct: lineCityCount.size, lines: Object.keys(index.lines || {}).length },
        fleetCity: { distinct: fleetCityCount.size, vehicles: Array.from(fleetCityCount.values()).reduce((a, b) => a + b, 0) },
      },
      unmatched: cityRows.filter((r) => !r.zh).map((r) => ({ value: r.raw, stops: r.stops, lines: r.lines, fleet: r.fleet, count: r.stops + r.lines + r.fleet })),
    },
  };
  for (const r of cityRows) {
    cityOut[r.raw] = { zh: r.zh, src: r.src, count: r.stops + r.lines + r.fleet, stops: r.stops, lines: r.lines, fleet: r.fleet };
  }
  fs.writeFileSync(CITY_OUT_FILE, JSON.stringify(cityOut) + '\n');

  // 4.7 写 JSON
  const json = {
    format: 'zh-geo/1',
    builtAt: new Date().toISOString(),
    source: 'Wikidata Q493522/Q55488/Q928830/Q2175765/Q953806 + data/index.json',
    license: 'Wikidata CC0',
    keys: {
      entries: '中文地名条目数组',
      z: '中文名', n: '荷兰语/当地原名', f: '法语名', t: '类型：station 站点 / city 城市 / place 地点',
      a: '纬度', o: '经度', s: 'De Lijn 站点 id（可对应 data/index.json）',
      w: 'Wikidata QID', l: '已归一化的别名（小写、去空格标点、去可省略后缀）',
      x: '仅人工补充条目出现：manual（Wikidata 暂无中文标签的 2025 合并市镇）',
      score: '仅 zhGeoSearch() 返回结果里附带的相关度分值',
      m: '仅 zhGeoSearch() 返回结果里附带的命中别名',
    },
    counts: { entries: all.length, ...entryByType },
    coverage,
    entries: all,
  };

  fs.writeFileSync(OUT_FILE, JSON.stringify(json) + '\n');

  // 4.7 报告
  const bytes = fs.statSync(OUT_FILE).size;
  console.log('');
  console.log('=== zh-geo.json ===');
  console.log(`条目 ${all.length} 条（city ${entryByType.city} / station ${entryByType.station} / place ${entryByType.place}；人工补充 ${all.filter((e) => e.x === 'manual').length}），${bytes} 字节`);
  console.log(`站点对齐：station 级 ${coverage.stationLevel} (${coverage.stationLevelPct}%) · city 级 ${coverage.cityLevel} (${coverage.cityLevelPct}%) · 任一 ${coverage.anyLevel} (${coverage.anyLevelPct}%)`);
  console.log('主要城市：' + Object.entries(majorStats).map(([k, s]) => `${k} ${s.covered}/${s.stops}`).join(' · '));
  if (coverage.localRule.stops) {
    console.log(`本地首词兜底：${coverage.localRule.stops} 站（${coverage.localRule.places.map((x) => `${x.token}→${x.zh} ${x.stops}`).join(', ')}）`);
  }
  if (coverage.uncoveredPlaces.length) {
    console.log('未覆盖地名：' + coverage.uncoveredPlaces.map((x) => `${x.p} ${x.stops}（${x.names.join(' / ')}）`).join(', '));
  }
  console.log(`未覆盖合计：${coverage.uncovered} 站`);
  console.log('未覆盖类型：' + coverage.uncoveredTypes.map((x) => `${x.type} ${x.stops}`).join(', '));
  console.log(`缓存目录：data/cache/（${['muni', 'stations', 'places'].filter((n) => fs.existsSync(path.join(CACHE_DIR, `wd-${n}.json`))).join(', ')}）`);

  const cityBytes = fs.statSync(CITY_OUT_FILE).size;
  const unmatchedRows = cityRows.filter((r) => !r.zh);
  console.log('');
  console.log('=== city-zh.json ===');
  console.log(`城市值 ${cityRows.length} 个，配到中文 ${matchedValues} 个（${Math.round((matchedValues / cityRows.length) * 1000) / 10}%），${cityBytes} 字节`);
  console.log(`字段：stops.p ${stopCityCount.size - (stopCityCount.has('') ? 1 : 0)} 个 / ${Object.keys(index.stops || {}).length} 次（另有空值 ${stopCityCount.get('') || 0} 站）· 线路主场城市 ${lineCityCount.size} 个 / ${Object.keys(index.lines || {}).length} 条线 · 车队 city ${fleetCityCount.size} 个 / ${Array.from(fleetCityCount.values()).reduce((a, b) => a + b, 0)} 辆`);
  if (unmatchedRows.length) {
    console.log('未配到中文：' + unmatchedRows.map((r) => `${r.raw || '(空)'}（站点${r.stops}/线路${r.lines}/车队${r.fleet}）`).join(', '));
  }

  return { json, search: buildSearch(json) };
}

function buildSearch(json) {
  const sandbox = { ZH_GEO_DATA: json, console };
  vm.createContext(sandbox);
  vm.runInContext(MATCHER_SRC, sandbox);
  return sandbox.zhGeoSearch;
}

function runTests(search) {
  const queries = ['布鲁塞尔', '鲁汶', '安特卫普中央车站', '根特圣彼得站', '鲁汶 station', '布鲁赛尔', 'Brugge', 'leuven station', '根特'];
  console.log('');
  console.log('=== zhGeoSearch() 样例 ===');
  for (const q of queries) {
    const res = search(q, 8);
    const top = res.slice(0, 4).map((r) => `${r.z}(${r.t}${r.s ? ' #' + r.s : ''}, ${r.score})`).join(' | ');
    console.log(`${q}  →  ${top || '（无结果）'}`);
  }
}

/* ------------------------------------------------------------------ *
 * 5. 可内嵌的模糊匹配器（ES5 语法，纯函数，无依赖）
 * ------------------------------------------------------------------ */

const MATCHER_SRC = String.raw`
/* zhGeoSearch — De Lijn 中文地名模糊匹配（ES5，无依赖）
 * 数据：把 data/zh-geo.json 的对象赋给 window.ZH_GEO_DATA / globalThis.ZH_GEO_DATA
 * 接口：zhGeoSearch(query, limit) → [{z,n,f,t,a,o,s,w,score,m}]
 *       limit 默认 8，最多 8；query 为空或未加载数据时返回 []
 *       也可先调用 zhGeoInit(data) 注入数据
 */
(function (root) {
  var ZH_SUFFIX = ['中央车站', '中央站', '火车站', '地铁站', '轻轨站', '电车站', '车站', '总站', '站'];
  var LAT_PREFIX = ['station', 'garede', 'gare', 'halte', 'stop', 'bahnhof'];
  var LAT_SUFFIX = ['railwaystation', 'trainstation', 'station', 'gare', 'halte', 'bahnhof', 'hbf'];
  var STOP_WORDS = ['station', 'gare', 'halte', 'stop', 'bahnhof', 'hbf', 'railwaystation', 'trainstation', 'perron'];
  var TYPES = { city: 0, place: 1, station: 2 };

  var DATA = root.ZH_GEO_DATA || null;
  var IDX = null;

  function foldAccents(s) {
    var map = { a: 'àáâãäå', e: 'èéêë', i: 'ìíîï', o: 'òóôõöø', u: 'ùúûü', y: 'ýÿ', c: 'ç', n: 'ñ' };
    var out = s;
    for (var k in map) {
      if (map.hasOwnProperty(k)) {
        out = out.replace(new RegExp('[' + map[k] + ']', 'g'), k);
      }
    }
    return out.replace(/ß/g, 'ss').replace(/æ/g, 'ae').replace(/œ/g, 'oe');
  }

  function norm(s) {
    if (s === null || s === undefined) return '';
    var t = String(s);
    if (t.normalize) {
      try { t = t.normalize('NFKD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
    }
    t = foldAccents(t);
    t = t.replace(/[\uFF01-\uFF5E]/g, function (c) {
      return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
    });
    t = t.replace(/\u3000/g, ' ');
    t = t.toLowerCase();
    return t.replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
  }

  function stripZh(s) {
    var t = s.replace(/[（(][^）)]*[）)]/g, '');
    var changed = true, i;
    while (changed) {
      changed = false;
      for (i = 0; i < ZH_SUFFIX.length; i++) {
        var suf = ZH_SUFFIX[i];
        if (t.length > suf.length && t.slice(-suf.length) === suf) {
          t = t.slice(0, -suf.length);
          changed = true;
          break;
        }
      }
    }
    return t;
  }

  function stripLatin(s) {
    var t = s.replace(/perron[0-9]+/g, ''), i;
    for (i = 0; i < LAT_PREFIX.length; i++) {
      var pre = LAT_PREFIX[i];
      if (t.length > pre.length + 2 && t.indexOf(pre) === 0) { t = t.slice(pre.length); break; }
    }
    for (i = 0; i < LAT_SUFFIX.length; i++) {
      var suf = LAT_SUFFIX[i];
      if (t.length > suf.length + 2 && t.slice(-suf.length) === suf) { t = t.slice(0, -suf.length); break; }
    }
    return t;
  }

  function isStopWord(s) {
    for (var i = 0; i < STOP_WORDS.length; i++) {
      if (s === STOP_WORDS[i]) return true;
    }
    return false;
  }

  function editDistance(a, b, max) {
    if (a === b) return 0;
    if (Math.abs(a.length - b.length) > max) return max + 1;
    var prev = [], cur = [], i, j;
    for (j = 0; j <= b.length; j++) prev[j] = j;
    for (i = 1; i <= a.length; i++) {
      cur[0] = i;
      var rowMin = i;
      var ca = a.charCodeAt(i - 1);
      for (j = 1; j <= b.length; j++) {
        var cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
        var val = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
        cur[j] = val;
        if (val < rowMin) rowMin = val;
      }
      if (rowMin > max) return max + 1;
      var tmp = prev;
      prev = cur;
      cur = tmp;
    }
    return prev[b.length];
  }

  function ensureIndex() {
    if (IDX !== null) return;
    var entries = (DATA && DATA.entries) || [];
    IDX = { entries: entries, buckets: {} };
    for (var i = 0; i < entries.length; i++) {
      var e = entries[i];
      var list = e.l || [];
      for (var j = 0; j < list.length; j++) {
        var a = list[j];
        if (!a || a.length < 2) continue;
        var k = a.charAt(0);
        if (!IDX.buckets[k]) IDX.buckets[k] = [];
        IDX.buckets[k].push({ i: i, a: a });
      }
    }
  }

  function typeBonus(t, intent) {
    if (t === 'city') return 20;
    if (t === 'place') return 8;
    return intent ? 30 : 4;
  }

  function scoreAlias(part, alias) {
    if (alias === part) return 1000;
    if (alias.indexOf(part) === 0) return 800 + (part.length > 12 ? 12 : part.length);
    if (part.length < 3) return 0;
    var max = part.length <= 4 ? 1 : 2;
    var d = editDistance(part, alias, max);
    if (d <= max) return d === 1 ? 620 : 420;
    return 0;
  }

  function collect(part, kind, best) {
    if (!part) return;
    if (kind === 'lat' && part.length < 2) return;
    var bucket = IDX.buckets[part.charAt(0)];
    if (!bucket) return;
    for (var i = 0; i < bucket.length; i++) {
      var item = bucket[i];
      var s = scoreAlias(part, item.a);
      if (!s) continue;
      var rec = best[item.i];
      if (!rec) rec = best[item.i] = { zh: 0, lat: 0, az: '', al: '' };
      if (kind === 'zh') {
        if (s > rec.zh) { rec.zh = s; rec.az = item.a; }
      } else {
        if (s > rec.lat) { rec.lat = s; rec.al = item.a; }
      }
    }
  }

  function zhGeoSearch(query, limit) {
    ensureIndex();
    if (!DATA || !IDX || !query) return [];
    var q = norm(String(query));
    if (!q) return [];

    var zhRuns = q.match(/[\u4e00-\u9fff]+/g) || [];
    var latRuns = q.match(/[a-z0-9]+/g) || [];
    var zhPart = stripZh(zhRuns.join(''));
    var latPart = latRuns.join('');
    latPart = stripLatin(latPart);
    if (isStopWord(latPart) || latPart.length < 2) latPart = '';
    if (zhPart.length < 1) zhPart = '';
    if (!zhPart && !latPart) return [];

    var intent = /车站|火车站|地铁站|轻轨站|电车站|总站|站|station|gare|halte|bahnhof/.test(q);

    var best = {};
    if (zhPart) collect(zhPart, 'zh', best);
    if (latPart) collect(latPart, 'lat', best);

    var out = [];
    for (var key in best) {
      if (!best.hasOwnProperty(key)) continue;
      var rec = best[key];
      var e = IDX.entries[key];
      if (!e) continue;
      var score, alias;
      if (rec.zh && rec.lat) {
        score = (rec.zh > rec.lat ? rec.zh : rec.lat)
          + (rec.zh < rec.lat ? rec.zh : rec.lat) * 0.3;
        alias = rec.zh >= rec.lat ? rec.az : rec.al;
      } else if (rec.zh) {
        score = rec.zh;
        alias = rec.az;
      } else {
        score = rec.lat;
        alias = rec.al;
      }
      score += typeBonus(e.t, intent);
      out.push({
        z: e.z, n: e.n, f: e.f, t: e.t, a: e.a, o: e.o, s: e.s, w: e.w,
        score: Math.round(score * 10) / 10, m: alias
      });
    }

    out.sort(function (x, y) {
      if (y.score !== x.score) return y.score - x.score;
      var tx = TYPES[x.t] === undefined ? 9 : TYPES[x.t];
      var ty = TYPES[y.t] === undefined ? 9 : TYPES[y.t];
      if (tx !== ty) return tx - ty;
      if (x.z.length !== y.z.length) return x.z.length - y.z.length;
      return x.z < y.z ? -1 : 1;
    });

    var max = limit === undefined || limit === null ? 8 : Number(limit);
    if (!isFinite(max) || max < 1) return [];
    if (max > 8) max = 8;
    return out.slice(0, max);
  }

  root.zhGeoSearch = zhGeoSearch;
  root.zhGeoInit = function (data) { DATA = data; IDX = null; root.ZH_GEO_DATA = data; };
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
`;

/* ------------------------------------------------------------------ *
 * 6. CLI
 * ------------------------------------------------------------------ */

if (ARGS.has('--print-matcher')) {
  process.stdout.write(MATCHER_SRC.trim() + '\n');
} else {
  build()
    .then(({ search }) => {
      if (ARGS.has('--test') || ARGS.has('--verify')) runTests(search);
    })
    .catch((err) => {
      console.error('[build-zh-geo] 失败：' + (err && err.message ? err.message : err));
      process.exit(1);
    });
}
