'use strict';
/**
 * 车队号 → 车型 / 车牌 / 车库 反查。
 *
 * 数据来源（全部匿名可读，不需要登录）：
 *   - busphoto.eu 的车辆清单页：list.php?did=（运营商/车库）、list.php?cid=（城市）
 *   - transphoto.org 的车辆清单页：list.php?did=（De Lijn 各车库，含 2024–25 新车）
 *   - busphoto.eu 的车型页 /model/<id>/ 与「公司 × 车型」页 list.php?did=<did>&mid=<id>
 *
 * 本地文件：
 *   data/fleet.json   离线车队库（由 tools/build-fleet.js 生成，带抓取时间与来源统计）
 *   data/models.json  车型目录（busphoto 车型 id ↔ 名称），用于生成车型页链接
 */
const fs = require('fs');
const path = require('path');
const { getText } = require('./http');

const ROOT = path.join(__dirname, '..');
const FLEET_DB = path.join(ROOT, 'data', 'fleet.json');
const CACHE = path.join(ROOT, 'fleet_cache.json');
const CACHE_TTL = 30 * 24 * 3600 * 1000; // 30 天

function loadDb() {
  if (!fs.existsSync(FLEET_DB)) return null;
  try {
    return JSON.parse(fs.readFileSync(FLEET_DB, 'utf8'));
  } catch { return null; }
}

function loadCache() {
  if (!fs.existsSync(CACHE)) return { entries: {} };
  try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch { return { entries: {} }; }
}

function saveCache(c) {
  fs.writeFileSync(CACHE, JSON.stringify(c, null, 1));
}

/** 车号归一化：去空格；保留前导零的原始字符串由调用方处理 */
function normNo(s) {
  return String(s || '').trim().replace(/\s+/g, '');
}

function decode(s) {
  return s.replace(/<[^>]+>/g, ' ')
    .replace(/&#039;/g, "'").replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&laquo;/g, '«').replace(/&raquo;/g, '»').replace(/&nbsp;/g, ' ')
    .replace(/&mdash;/g, '—').replace(/&times;/g, '×')
    .replace(/\s+/g, ' ').trim();
}

/**
 * 解析 busphoto / transphoto 的车辆表格 → [{no,url,plate,model,facility,remarks,noPhoto}]
 * 两站表格列不同，但都以 class 标识：n=车号, g=车牌, cs=车型/底盘/公司, ds=备注。
 * 因此：车型取第一个 cs，公司取最后一个 cs（busphoto 才有独立的公司列）。
 * 注意：URL 必须按来源站点拼接（两站车辆页路径相同但域名不同，拼错会抓到别国同号车的底盘）。
 */
function parseRows(html, site) {
  const host = site === 'transphoto' ? 'https://transphoto.org' : 'https://busphoto.eu';
  const out = [];
  for (const tr of html.match(/<tr[^>]*>[\s\S]*?<\/tr>/g) || []) {
    const cells = [...tr.matchAll(/<td[^>]*class="([^"]*)"[^>]*>([\s\S]*?)<\/td>/g)].map((m) => ({
      cls: m[1],
      txt: decode(m[2]),
      href: (m[2].match(/href="([^"]+)"/) || [, ''])[1],
      noPhoto: /class="nf"/.test(m[2]),
    }));
    if (!cells.length) continue;
    const no = cells[0].txt;
    if (!/^[0-9]{2,8}$/.test(no)) continue;
    const cs = cells.filter((c) => c.cls.split(/\s+/).includes('cs'));
    const ds = cells.find((c) => c.cls.split(/\s+/).includes('ds'));
    out.push({
      no,
      url: cells[0].href ? host + cells[0].href.replace(/^https?:\/\/(?:www\.)?(?:busphoto\.eu|transphoto\.org)/, '') : '',
      plate: (cells.find((c) => c.cls.split(/\s+/).includes('g')) || {}).txt || '',
      model: (cs[0] || {}).txt || '',
      facility: cs.length > 1 ? (cs[cs.length - 1] || {}).txt || '' : '',
      remarks: (ds || {}).txt || '',
      noPhoto: (cells[0] || {}).noPhoto || false,
    });
  }
  return out;
}

/**
 * 查询一个车队号：
 *   1) fleet_cache.json 命中且未过期 → 直接返回
 *   2) data/fleet.json 精确匹配 → 写入缓存并返回
 *   3) 都未命中 → 返回 degraded 结果，不伪造任何车型
 */
async function lookup(vehicleId, opts = {}) {
  const key = normNo(vehicleId);
  const cache = loadCache();
  const hit = cache.entries[key];
  const now = Date.now();
  if (hit && now - Date.parse(hit.fetchedAt) < CACHE_TTL) {
    return { ...hit, fromCache: true };
  }

  const db = loadDb();
  const found = db && db.vehicles ? db.vehicles[key] : null;
  if (found && found.length) {
    const best = found[0];
    const rec = {
      no: key,
      status: 'ok',
      model: best.model || '',
      plate: best.plate || '',
      depot: best.depot || '',
      city: best.city || '',
      source: 'busphoto.eu',
      sourceUrl: best.url || '',
      fetchedAt: new Date().toISOString(),
      dbFetchedAt: db.fetchedAt,
    };
    cache.entries[key] = rec;
    saveCache(cache);
    return rec;
  }

  const rec = {
    no: key,
    status: 'miss',
    model: '',
    source: 'none',
    fetchedAt: new Date().toISOString(),
    searchLinks: searchLinks(key),
    note: db ? '本地球队库（busphoto / transphoto 抓取）中没有该车号' : '尚未生成 data/fleet.json（先运行 node tools/build-fleet.js）',
  };
  cache.entries[key] = rec;
  saveCache(cache);
  return rec;
}

function searchLinks(no) {
  return {
    busphoto: `https://busphoto.eu/search.php?q=${encodeURIComponent(no)}`,
    busphotoVeh: `https://busphoto.eu/vsearch.php?st=${encodeURIComponent(no)}`,
    transphoto: `https://transphoto.org/search.php?q=${encodeURIComponent(no)}`,
    transphotoVeh: `https://transphoto.org/vsearch.php?st=${encodeURIComponent(no)}`,
  };
}

/** 实测：两站的搜索页对匿名访问都要求登录；这里把结论做成可复现的探测函数 */
async function probeSearchAccess() {
  const targets = [
    ['busphoto.eu', 'https://busphoto.eu/vsearch.php?st=2074'],
    ['transphoto.org', 'https://transphoto.org/vsearch.php?st=2074'],
  ];
  const out = [];
  for (const [site, url] of targets) {
    try {
      const r = await getText(url, { timeout: 25000 });
      const body = r.text;
      const loginWall = /(Вы должны войти|должны войти|must log in|Please log in|Sign in to search|Войти)/i.test(body);
      out.push({ site, url, status: r.status, loginWall, ok: r.status === 200 && !loginWall });
    } catch (e) {
      out.push({ site, url, status: 0, loginWall: false, ok: false, error: e.message });
    }
  }
  return out;
}

module.exports = { lookup, parseRows, loadDb, loadCache, normNo, probeSearchAccess, searchLinks, decode };
