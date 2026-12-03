'use strict';
/**
 * De Lijn 车号 → zone01/Hercules 记录（车型、底盘、车牌、运营商、服役区间）
 *
 * 取数路径（已实测）：
 *   GET https://www.zone01.be/hercules/resultaten?q=<车号>
 *   结果页表格里直接带 carrosserie/chassis、车主、busnummer、kenteken、服役起止日期和详情页链接 bus/Hxxxxx，
 *   因此一次请求即可得到全部字段。6 位号基本唯一；4 位号常出现「Te veel resultaten」，
 *   此时退化为用车牌搜（q=<车牌>），再从结果行里挑 busnummer 与目标完全相同的行。
 *   高级搜索 POST /hercules/resultaat_uitgebreid 实测返回空结果段，不采用。
 *
 * 约束：单并发、请求间隔 ≥1.6s、每个车号结果落盘缓存（data/cache/zone01/<车号>.json），重跑跳过。
 * robots.txt 为 Disallow: /，用户已授权使用；这里只查本车队编号，不遍历站点。
 *
 * 用法：
 *   node tools/zone01-fleet.js --sample              # 30 台小样 → data/zone01-fleet.sample.json
 *   node tools/zone01-fleet.js --only 331118,2017
 *   node tools/zone01-fleet.js --limit 30
 *   node tools/zone01-fleet.js                      # 全量 → data/zone01-fleet.json
 */
const fs = require('fs');
const path = require('path');
const { get } = require('./zone01-fetch');

const ROOT = path.join(__dirname, '..');
const FLEET = path.join(ROOT, 'data', 'fleet.json');
const CACHE_DIR = path.join(ROOT, 'data', 'cache', 'zone01');
const RAW_DIR = path.join(CACHE_DIR, 'raw');
const OUT = path.join(ROOT, 'data', 'zone01-fleet.json');
const SAMPLE_OUT = path.join(ROOT, 'data', 'zone01-fleet.sample.json');

const RATE = 1600; // ms，实测站点响应 0.15-0.6s，留足间隔
const EXTRA_NOS = ['331118']; // 车队库里没有、但用户点名要查的号
/* 车型大类：用于排除「电车号撞到同名公交」的假命中（zone01 只收公交，电车查不到） */
const MODEL_MODES = (() => {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'model-modes.json'), 'utf8')) || {};
  } catch (e) { return {}; }
})();
function isTramModel(name) {
  const nm = String(name || '').trim();
  if (!nm) return false;
  const mm = MODEL_MODES[nm];
  if (mm === 'tram') return true;
  if (mm === 'bus') return false;
  return /(urbos|hermelijn|albatros|pcc|cgta|flexity|t2000|bombardier|siemens|motor car|tram|моторн|вагон|трамвай)/i.test(nm);
}

/* ---------- 运营商核对 ----------
   zone01 是比利时全国车辆库，同一个 4 位号会同时属于不同运营商的不同车：
   6301-6313 是 De Lijn 根特的 PCC 电车，zone01 上却挂着 TEC Brabant Wallon 的
   Irisbus Arway；6314-6352 同理被 OTW 的 Volvo 8900 / Irizar i4 L 占住。
   只按车号取命中，就会把瓦隆公交的车身、车牌、服役年份挂到根特电车上。

   所以命中必须再过一道运营商闸门：只认 De Lijn 集团与它的承包商，
   TEC / OTW / STIB / MIVB / NMVB-SNCV / SNCB 这些别家运营商一条都不收。
   白名单不写死：把现有 zone01-fleet.json 里已人工核对过的 operator 汇总再剔除别家，
   得到 De Lijn 体系的实际名单；新承包商不在名单里时宁可记「运营商待核」。 */
const OTHER_OPS = /^(stib|mivb|tec|otw|nmvb|sncv|sncb)\b/i;
/* 公司名的通用词，不参与同一性判断（否则 "Autobus Kruger" 会跟任何 Autobus 公司撞上） */
const OWNER_STOP = new Set([
  'autobus', 'autobussen', 'autobusbedrijf', 'autocars', 'reizen', 'tours', 'cars',
  'coach', 'partners', 'vervoer', 'bussen', 'personenvervoer', 'maatschappij',
  'company', 'transport', 'in', 'contract', 'huur', 'rented', 'van', 'der', 'het',
  'en', 'nv', 'bvba', 'bv', 'zn', 'zonen', 'zoon', 'co',
]);
function ownerTokens(s) {
  return new Set(String(s || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length >= 3 && !OWNER_STOP.has(t)));
}
/** 两家是不是同一家：去掉通用词后共享任一显著词即算同一家 */
function sameOwner(a, b) {
  const A = ownerTokens(a);
  const B = ownerTokens(b);
  if (!A.size || !B.size) return false;
  for (const t of A) if (B.has(t)) return true;
  return false;
}
/** 从既有车队库记录里汇总 De Lijn 体系的运营商名单 */
function buildOwnerWhitelist(z01) {
  const list = ['De Lijn'];
  for (const v of Object.values(z01 || {})) {
    if (!v || !v.operator) continue;
    if (OTHER_OPS.test(v.operator)) continue;
    if (!list.some((x) => x === v.operator)) list.push(v.operator);
  }
  return list;
}
/** 运营商判定三档：
 *  no  = 别家运营商（TEC/OTW/STIB/MIVB/NMVB-SNCV/SNCB），同号必是另一台车，直接拒；
 *  yes = De Lijn 集团或已知承包商（白名单命中）；
 *  new = 名单里还没有的法兰德斯承包商（如 Geenens / Heyerick / Rebex / Emiel Lenoir），
 *        放行但单独记一笔，供合并时人工复核 —— 一刀切会把整批合法承包商车丢掉。 */
/* 车主串里的状态前缀：`(huur/rented) : X`、`(in contract:) X`、`(pis)` 是 zone01 标注这辆车
   当时是租用/代运营/临时投入，括号里的词不是公司名。判归属、分组前都要先剥掉。 */
const stripOwnerPrefix = (s) => String(s || '').trim().replace(/^\s*\([^)]*\)\s*:?\s*/, '').trim();
function ownerVerdict(owner, whitelist) {
  const o = stripOwnerPrefix(owner);
  if (!o) return 'no';
  if (OTHER_OPS.test(o)) return 'no';
  /* 三类不能收，哪怕白名单里没有也不会误放：
     erfgoed = 遗产/博物馆车（不再运营）；unknown = 车主不明；PL-/NL-/DE- = 非比利时牌照来源。 */
  if (/erfgoed|^unknown\b|\b(PL|NL|DE|FR)-/i.test(o)) return 'no';
  if (/^de\s*lijn\b/i.test(o)) return 'yes';
  if ((whitelist || []).some((w) => w === o || sameOwner(o, w))) return 'yes';
  return 'new';
}
/** 本地车队库把某号标成有轨电车（车场名带 tram / 车型表判 tram）。
    不能只看 site==='transphoto'：transphoto 也收录巴士（如 3105 BYD K9UD）。 */
function localIsTram(no, fleet) {
  const arr = fleet[no] || [];
  return arr.some((c) => c && (/tram/i.test(String(c.depot || '')) || isTramModel(c.model)));
}

/* 小样：覆盖 6 位号（鲁汶/安特卫普/根特/科特赖克各若干）、4 位老号、5 位号、电车（预期 0 命中） */
const SAMPLE = [
  '331118', '331004', '331131', '331211', '621091',          // 安特卫普 6 位
  '221903', '221907', '221922', '301062',                     // 鲁汶 6 位（Staca/Van Mullem）
  '200604', '110343', '202506', '204002',                     // 根特 6 位（Ganda/Waaslandia/Zwalmbus/Weyn）
  '660045', '660040', '660041', '660044',                     // 西弗兰德（Parmentier）
  '110344',                                                   // 安特卫普（KAV）
  '2017', '1001', '1021',                                     // 4 位老号
  '2538', '2540', '2885', '2886', '2901',                     // 4 位新段
  '100358', '101059',                                        // 6 位（承包商）
  '6207', '6332',                                             // 电车（预期 0）
];

const args = process.argv.slice(2);
const force = args.includes('--force');
const sampleMode = args.includes('--sample');
const skipTrams = args.includes('--skip-trams');
const BATCH = 200; // 每批落盘一次，便于中断续跑
const onlyIdx = args.indexOf('--only');
/* --only-file=路径：从 JSON 数组读车号清单，补抓上千台时避免命令行过长 */
const onlyFileArg = args.find((a) => a.startsWith('--only-file='));
const only = onlyFileArg
  ? JSON.parse(fs.readFileSync(path.join(ROOT, onlyFileArg.slice(12)), 'utf8'))
  : onlyIdx >= 0
    ? args[onlyIdx + 1].split(',').map((s) => s.trim()).filter(Boolean)
    : null;
const limitIdx = args.indexOf('--limit');
const limit = limitIdx >= 0 ? Number(args[limitIdx + 1]) || 0 : 0;
const outIdx = args.findIndex((a) => a.startsWith('--out='));
const OUT_FILE = outIdx >= 0 ? args[outIdx].slice(6)
  : sampleMode ? SAMPLE_OUT : OUT;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastReqAt = 0;
let reqCount = 0;

async function throttledGet(url) {
  const wait = RATE - (Date.now() - lastReqAt);
  if (wait > 0) await sleep(wait);
  lastReqAt = Date.now();
  reqCount++;
  let r;
  try {
    r = await get(url, { referer: 'https://www.zone01.be/hercules' });
  } catch (e) {
    await sleep(3000);
    r = await get(url, { referer: 'https://www.zone01.be/hercules' });
  }
  return r;
}

/* zone01 的日期有三种精度：dd.mm.yyyy（到日）、mm.yyyy（到月）、yyyy（到年）。
   早期版本只认第一种，另外两种直接丢成空串，后果很重：
     · to 丢空 → 已退役的车被当成还在服役（如 3734 的 RHP-403，实际 09.2017 就退了）；
     · from 丢空 → 排序排到最后，"同号取最新一台"反而取到最老的那台（如 3734 的 BYD 2026 年新车）。
   全库统计：mm.yyyy 形态 11261 处、纯年份 2678 处，都不能丢。
   精度不足的补 01，只用于「有没有结束」「谁更新」这类比较，不代表真实日月。 */
const p2 = (s) => String(s || '').padStart(2, '0');
const iso = (d) => {
  const s = String(d || '');
  let m = /(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(s);
  if (m) return `${m[3]}-${p2(m[2])}-${p2(m[1])}`;   // dd.mm.yyyy
  m = /(\d{1,2})\.(\d{4})/.exec(s);
  if (m) return `${m[2]}-${p2(m[1])}-01`;             // mm.yyyy → 当月 1 日
  m = /(?<!\d)((?:19|20)\d{2})(?!\d)/.exec(s);
  if (m) return `${m[1]}-01-01`;                      // yyyy → 当年 1 月 1 日
  return '';
};
/* 段内第一个日期，三种精度都认（from 用的就是段首这个） */
const DATE_ANY = /(\d{1,2}\.\d{1,2}\.\d{4}|\d{1,2}\.\d{4}|(?<!\d)(?:19|20)\d{2}(?!\d))/;
const stripTags = (s) => String(s || '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();

/** 结果页 → {count, tooMany, rows:[{zhid,body,chassis,hist:[...]}]} */
function parseResults(html) {
  const tooMany = /Te veel resultaten/.test(html);
  const m = /leverde <strong>(\d+)<\/strong>/.exec(html);
  const count = m ? Number(m[1]) : tooMany ? -1 : 0;
  const rows = [];
  if (!count) return { count, tooMany, rows };

  const tableStart = html.indexOf('<table class="table" id="example">');
  if (tableStart < 0) return { count, tooMany, rows };
  /* 明细表是嵌套表，会先出现 </tbody></table>；取页面里最后一个作为外壳表的结束 */
  const tableBody = html.slice(tableStart, html.lastIndexOf('</tbody></table>'));

  /* 每条结果（一辆车）都有一张 <table id="herculesdetails"> 明细表；
     它的前一小段是 carrosserie/chassis 单元格，后面到该表 </table> 是车主历史 */
  const parts = tableBody.split('<table id="herculesdetails">');
  for (let k = 1; k < parts.length; k++) {
    const tail = parts[k - 1].slice(parts[k - 1].lastIndexOf('<tr>'));
    const bc = /<td[^>]*>([^<]*)<br\/>([^<]*)<\/td>/.exec(tail);
    const details = parts[k].slice(0, parts[k].indexOf('</table>'));
    const zhid = (/href="bus\/([A-Za-z0-9]+)"/.exec(details) || [])[1] || '';
    const hist = [];
    for (const seg of details.split('<span class="dates">').slice(1)) {
      const h = {
        from: iso((DATE_ANY.exec(seg) || [])[1]),
        owner: stripTags((/class="owners">([\s\S]*?)<\/span>/.exec(seg) || [])[1]),
        plate: stripTags((/class="kenteken">([\s\S]*?)<\/span>/.exec(seg) || [])[1]),
        to: iso((/<td style="width:15%">([\s\S]*?)<\/td>/.exec(seg) || [])[1]),
        busnr: '',
        opNo: '',
      };
      for (const s of seg.matchAll(/<span class="busnr">([\s\S]*?)<\/span>/g)) {
        const txt = stripTags(s[1]);
        if (/<img/.test(s[1])) h.opNo = txt;        // 带 logo 的是集团/车队编号
        else if (txt) h.busnr = txt;                // 纯文本才是车辆编号
      }
      hist.push(h);
    }
    rows.push({
      zhid,
      body: bc ? bc[1].trim() : '',
      chassis: bc ? bc[2].trim() : '',
      hist,
    });
  }
  return { count, tooMany, rows };
}

/** 按 from 倒序（最近的一段在前）。日期缺失的排最后。 */
function byFromDesc(a, b) {
  return String(b.from || '').localeCompare(String(a.from || ''));
}

/** 车号严格相等：只去首尾空白，不按前缀/包含匹配。
 *  zone01 的搜索是模糊的，搜 "1234" 会把 "123456" 的车一起带回来，
 *  这里必须全等，一位都不能差。 */
function sameNo(a, b) {
  return String(a == null ? '' : a).trim() === String(b == null ? '' : b).trim();
}

/** 从结果行里挑出「当前挂这个号」的那台车。
 *
 *  返回 { pick, reject, newOps }
 *
 *  三条硬规则（用户要求，数据库准确度优先）：
 *   1. 编号全等 —— 搜索 "1234" 时返回的 "123456" 一律不算；只有当前段的编号 == 目标号才收。
 *      车号会被回收，同一号历史上挂过 A 车、现在挂 B 车，取当前段才对应路上跑的那台。
 *   2. 运营商匹配 —— 当前段车主必须是 De Lijn 集团或它的承包商。STIB/MIVB/TEC/OTW 也有电车，
 *      且车号与 De Lijn 大量重叠，不设这道闸就会把别家同号车的车型挂过来。
 *   3. 在役 —— 当前段已有结束日期说明该车已退役/转出，不能当现役车写库。
 *  同一号同运营商有多台车时，取 from 最新的一台。
 */
function pickHit(res, no, preferPlate, fleetModel, ctx = {}) {
  const target = String(no || '').trim();
  if (!target) return { pick: null, reject: '' };

  const cands = [];
  const near = [];
  for (const r of res.rows) {
    if (!r.hist || !r.hist.length) continue;
    const segs = r.hist.filter((h) => sameNo(h.busnr, target));
    if (!segs.length) {
      /* 只记下「近似号」，用于区分「根本没这台车」和「有 123456 但不是 1234」 */
      for (const h of r.hist) {
        const t = String(h.busnr || '').trim();
        if (t && t.length > target.length && t.startsWith(target)) near.push(t);
      }
      continue;
    }
    /* 当前段 = from 最新的一段；若该段没写车号，退回「挂过这个号的最后一段」 */
    let cur = r.hist.slice().sort(byFromDesc)[0];
    if (!String(cur.busnr || '').trim()) cur = segs[segs.length - 1];
    if (!sameNo(cur.busnr, target)) {
      /* 这个号是历史号，现在这辆车挂的是别的号（例如 1234 → 123456），不是目标 */
      const t = String(cur.busnr || '').trim();
      if (t && t.startsWith(target)) near.push(t);
      continue;
    }
    cands.push({ r, cur });
  }

  if (!cands.length) {
    const uniq = [...new Set(near)].slice(0, 3);
    return { pick: null, reject: uniq.length ? `仅命中近似号（${uniq.join(' / ')}）` : '' };
  }

  /* 本地库认定这台是有轨电车：zone01 只收公交，同号命中必是别家的车，整条不取 */
  if (ctx.localIsTram) {
    return { pick: null, reject: '本地库标记为有轨电车，zone01 只收公交' };
  }

  /* 运营商闸门先于车牌校验。
     原因：车号在同一运营商内部唯一，而车牌可能属于另一家公司的同号车。
     3734 就是典型——本地记的车牌 CGQ-741 属瓦隆 TEC Hainaut，若先按车牌挑，
     会精确地挑中那台别家车，然后才被运营商拦掉，结果连 De Lijn 自己的新车一起丢了。 */
  const sane = [];
  const newOps = [];
  let otherOwner = '';
  for (const x of cands) {
    const v = ownerVerdict(x.cur.owner, ctx.ownerWhitelist);
    if (v === 'no') { if (!otherOwner) otherOwner = stripOwnerPrefix(x.cur.owner) || ''; continue; }
    if (v === 'new') newOps.push(stripOwnerPrefix(x.cur.owner));
    sane.push(x);
  }
  if (!sane.length) {
    const names = [...new Set(cands.map((x) => stripOwnerPrefix(x.cur.owner)).filter(Boolean))].slice(0, 3).join(' / ');
    return { pick: null, reject: `同号属别家运营商（${names || otherOwner || '车主为空'}）` };
  }

  /* 退役闸门（按运营商分组后判）。
     车号在同一运营商内部是唯一的：同号出现多台，只能是「老车退役后号码被回收」。
     所以先按车主分组，每组只保留 from 最新的那一台，再看它有没有结束日期。
     不能直接对全体候选过滤 to——zone01 有大量 1990 年代老车根本没填结束日期，
     那样它们会以「在役」身份活下来，把真正的新车顶掉（实测 109214：2026 年的车被 1970 年的替掉）。 */
  const groupKey = (x) => stripOwnerPrefix(x.cur.owner).toLowerCase().replace(/\s+/g, ' ') || '(空)';
  const groups = new Map();
  for (const x of sane) {
    const g = groupKey(x);
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(x);
  }
  const latest = [];
  for (const [, arr] of groups) {
    arr.sort((a, b) => byFromDesc(a.cur, b.cur));
    latest.push(arr[0]);
  }
  const live = latest.filter((x) => !x.cur.to);
  if (!live.length) {
    const x = latest.sort((a, b) => byFromDesc(a.cur, b.cur))[0];
    return { pick: null, reject: `同号车辆已退役（${x.cur.to || '日期不明'}）` };
  }

  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const plateKey = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const wantPlate = plateKey(preferPlate);
  /* 车队库里的车型名常和 zone01 写法不同，只做弱匹配：车型词出现在 body/chassis 里就加分 */
  const modelTokens = norm(fleetModel).split(' ').filter((t) => t.length >= 3);

  const scored = live.map((x) => {
    let score = 0;
    /* 车牌一致是最强身份证据，单独一层（10 分），同层里再比谁最新 */
    if (wantPlate && plateKey(x.cur.plate) === wantPlate) score += 10;
    if (/de\s*lijn/i.test(String(x.cur.owner || ''))) score += 2;
    const text = norm(x.r.body + ' ' + x.r.chassis);
    for (const t of modelTokens) if (text.includes(t)) score += 1;
    return { ...x, score };
  });
  /* 同运营商同号多台车：取最新（from 最大）的那台 */
  scored.sort((a, b) => (b.score - a.score) || byFromDesc(a.cur, b.cur));
  return { pick: scored[0], reject: '', newOps: [...new Set(newOps)] };
}

function toRecord(pick) {
  const { r } = pick;
  const h = pick.cur || pick.h || {};
  return {
    zhid: r.zhid,
    plate: h.plate || '',
    body: r.body || '',
    chassis: r.chassis || '',
    operator: h.owner || '',
    opNo: h.opNo || '',
    from: h.from || '',
    to: h.to || '',
    url: r.zhid ? `https://www.zone01.be/hercules/bus/${r.zhid}` : '',
  };
}

async function search(q) {
  const url = 'https://www.zone01.be/hercules/resultaten?q=' + encodeURIComponent(q);
  const r = await throttledGet(url);
  const rawName = q.replace(/[^a-z0-9]+/gi, '_').slice(0, 60) + '.html';
  try { fs.writeFileSync(path.join(RAW_DIR, rawName), r.text); } catch (e) { /* 原始页仅用于排障 */ }
  return { q, url, status: r.status, bytes: r.text.length, ...parseResults(r.text) };
}

/** 单个车号：4 位及以下先用车牌查（同号车太多），否则先按车号查，失败再退回车牌 */
async function lookup(no, plates, fleetModel, ctx = {}) {
  const attempts = [];
  let reject = '';
  const newOps = new Set();
  const note = (a, kind) => attempts.push({
    q: a.q,
    kind,
    count: a.count,
    tooMany: a.tooMany,
    exact: a.rows.filter((r) => r.hist.some((h) => h.busnr === no)).length,
  });
  /* 命中要同时过「运营商 + 方式」闸门；被挡下的原因留最后一次，写进缓存供人工复核 */
  const take = (r) => {
    if (r.pick) {
      for (const o of (r.newOps || [])) newOps.add(o);
      return toRecord(r.pick);
    }
    if (r.reject) reject = r.reject;
    return null;
  };
  const tryPlate = async (plate) => {
    const a = await search(plate);
    note(a, 'plate');
    return take(pickHit(a, no, plate, fleetModel, ctx));
  };

  if (no.length <= 4) {
    for (const plate of plates.slice(0, 2)) {
      const r = await tryPlate(plate);
      if (r) return { result: r, attempts, reject, newOps: [...newOps] };
    }
  }

  const a1 = await search(no);
  note(a1, 'busnr');
  const rec1 = take(pickHit(a1, no, plates[0], fleetModel, ctx));
  if (rec1) return { result: rec1, attempts, reject, newOps: [...newOps] };

  if (a1.tooMany) {
    const a2 = await search(no + ' De Lijn');
    note(a2, 'busnr+owner');
    const rec2 = take(pickHit(a2, no, plates[0], fleetModel, ctx));
    if (rec2) return { result: rec2, attempts, reject, newOps: [...newOps] };
  }

  if (no.length > 4) {
    for (const plate of plates.slice(0, 2)) {
      const r = await tryPlate(plate);
      if (r) return { result: r, attempts, reject, newOps: [...newOps] };
    }
  }
  return { result: null, attempts, reject, newOps: [...newOps] };
}

function loadCache(no) {
  if (force) return null;
  try { return JSON.parse(fs.readFileSync(path.join(CACHE_DIR, no + '.json'), 'utf8')); } catch (e) { return null; }
}
function saveCache(no, val) {
  try { fs.writeFileSync(path.join(CACHE_DIR, no + '.json'), JSON.stringify(val)); } catch (e) { /* 缓存失败不影响本轮结果 */ }
}

const compact = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** 本地车队库 vs zone01 的差异清单（以 zone01 为准，这里只记录，不改本地数据） */
function buildConflicts(out, fleet) {
  const list = [];
  for (const [no, v] of Object.entries(out)) {
    if (!v) continue;
    const cands = fleet[no] || [];
    const local = cands[0];
    if (!local) continue; // 车队库里没有这个号（如 331118），无从比对
    if (local.plate && compact(local.plate) !== compact(v.plate)) {
      list.push({ no, field: 'plate', local: local.plate, zone01: v.plate, zhid: v.zhid, url: v.url });
    }
    if (local.model && compact(local.model) !== compact(v.body)) {
      list.push({ no, field: 'model', local: local.model, zone01: [v.body, v.chassis].filter(Boolean).join(' / '), zhid: v.zhid, url: v.url });
    }
    const a = compact(local.depot);
    const b = compact(v.operator);
    if (a && b && !(a.includes(b) || b.includes(a))) {
      list.push({ no, field: 'operator', local: local.depot, zone01: v.operator, zhid: v.zhid, url: v.url });
    }
  }
  return list;
}

/** zone01 车型（body）原值去重清单：车型 → 台数，供判断命名习惯，不做归一 */
function buildBodyCounts(out) {
  const counts = new Map();
  for (const v of Object.values(out)) {
    if (!v) continue;
    const k = v.body || '(空)';
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([body, count]) => ({ body, count }))
    .sort((a, b) => b.count - a.count || a.body.localeCompare(b.body));
}

if (require.main === module) (async () => {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  fs.mkdirSync(RAW_DIR, { recursive: true });

  const fleet = JSON.parse(fs.readFileSync(FLEET, 'utf8')).vehicles;
  const platesOf = (no) => {
    const arr = fleet[no] || [];
    return [...new Set(arr.map((x) => x.plate).filter(Boolean))];
  };
  const modelOf = (no) => ((fleet[no] || [])[0] || {}).model || '';

  /* 运营商白名单取自「已经核对过的」zone01 车队库（读输出文件本身，重抓时也有效），
     再并上本地车队库的车场名，避免新承包商被一刀切掉。 */
  let prevZ01 = {};
  try { prevZ01 = JSON.parse(fs.readFileSync(OUT, 'utf8')) || {}; } catch (e) { prevZ01 = {}; }
  const ownerWhitelist = buildOwnerWhitelist(prevZ01);
  for (const arr of Object.values(fleet)) {
    for (const c of arr) {
      const d = c && c.depot;
      if (d && !OTHER_OPS.test(d) && !ownerWhitelist.includes(d)) ownerWhitelist.push(d);
    }
  }
  console.log(`运营商白名单 ${ownerWhitelist.length} 条（De Lijn 集团 + 承包商）`);
  const ctxOf = (no) => ({
    ownerWhitelist,
    localIsTram: localIsTram(no, fleet),
    localPlates: platesOf(no),
  });

  let list;
  if (only) list = only;
  else if (sampleMode) list = SAMPLE;
  else list = [...new Set([...Object.keys(fleet), ...EXTRA_NOS])];
  if (limit) list = list.slice(0, limit);

  const out = {};
  const startedAt = Date.now();
  let hits = 0;
  let misses = 0;
  const missList = [];
  const rejectedList = [];   // 有同号命中但被运营商/方式闸门挡下的（不做进车队库，留档人工复核）
  const byLen = {};
  let servedFromCache = 0;
  let skippedTrams = 0;
  const fields = { zhid: 0, plate: 0, body: 0, chassis: 0, operator: 0, from: 0, to: 0, url: 0, all: 0 };
  const CONFLICT_FILE = path.join(ROOT, 'data', 'zone01-conflicts.json');
  const BODY_COUNTS_FILE = path.join(ROOT, 'data', 'zone01-body-counts.json');
  const PROGRESS_FILE = path.join(CACHE_DIR, '_progress.json');
  const writeProgress = (note) => {
    fs.writeFileSync(PROGRESS_FILE, JSON.stringify({
      at: new Date().toISOString(),
      note,
      total: list.length,
      processed: Object.keys(out).length,
      hit: hits,
      miss: misses,
      skippedTrams,
      requests: reqCount,
      elapsedSec: +((Date.now() - startedAt) / 1000).toFixed(1),
    }));
  };
  console.log(`全量启动：共 ${list.length} 台，电车跳过=${skipTrams}，间隔=${RATE}ms，输出 ${path.relative(ROOT, OUT_FILE)}`);
  writeProgress('start');

  for (const [i, no] of list.entries()) {
    const cached = loadCache(no);
    if (cached) {
      out[no] = cached.result;
      servedFromCache++;
    } else {
      /* 电车直接记 null，不发请求（用户已确认 zone01 不收电车） */
      if (skipTrams && isTramModel(modelOf(no))) {
        out[no] = null;
        skippedTrams++;
        saveCache(no, {
          no,
          at: new Date().toISOString(),
          ok: false,
          reject: '电车，zone01 不收，未请求',
          result: null,
          attempts: [],
          srcPlates: platesOf(no),
        });
      } else {
        /* 单台请求失败（超时 / TLS 抖动）不能带走整轮抓取：记一次未命中、不落缓存，
           下次重跑会自动重试这一台。批量补抓时站点偶尔会连续超时，这条 try/catch 是必需的。 */
        let result = null, attempts = [], rejectReason = '', newOps = [];
        for (let tr = 0; tr < 3 && result === null; tr++) {
          try {
            const r = await lookup(no, platesOf(no), modelOf(no), ctxOf(no));
            result = r.result; attempts = r.attempts; rejectReason = r.reject || '';
            newOps = r.newOps || [];
            break;
          } catch (e) {
            if (tr === 2) { attempts = [{ q: no, kind: 'error', error: String(e && e.message || e) }]; }
            else await sleep(4000);
          }
        }
        /* 电车号在 zone01 只会撞到同号的公交记录；这类命中判为未命中 */
        let finalResult = result;
        let reject = rejectReason;
        if (result && isTramModel(modelOf(no)) && !isTramModel(result.body + ' ' + result.chassis)) {
          finalResult = null;
          reject = '电车号撞到公交记录';
        }
        if (!finalResult && reject) rejectedList.push({ no, reason: reject });
        out[no] = finalResult;
        if (!(attempts[0] && attempts[0].kind === 'error')) {
          saveCache(no, {
            no,
            at: new Date().toISOString(),
            ok: !!finalResult,
            reject,
            result: finalResult,
            attempts,
            opNew: newOps,          // 白名单里还没有的承包商：放行了，但留档待人工核
            srcPlates: platesOf(no),
          });
        }
      }
    }
    const v = out[no];
    if (v) hits++; else { misses++; missList.push(no); }
    if (v) {
      for (const k of ['zhid', 'plate', 'body', 'chassis', 'operator', 'from', 'to', 'url']) if (v[k]) fields[k]++;
      if (['zhid', 'plate', 'body', 'chassis', 'operator', 'opNo', 'from', 'url'].every((k) => v[k])) fields.all++;
    }
    const len = no.length;
    byLen[len] = byLen[len] || { hit: 0, miss: 0 };
    byLen[len][v ? 'hit' : 'miss']++;

    if (only || sampleMode) {
      const src = fleet[no] ? (fleet[no][0].model || '') + ' / ' + (fleet[no][0].plate || '-') : '（车队库无此号）';
      console.log(`${no} | ${src} | ${v ? `${v.zhid} ${v.body} · ${v.plate} · ${v.operator} | ${v.from}→${v.to}` : '未命中'}`);
    }
    /* 每 200 台落盘一次，保证中断后可直接续跑（--only 补抓同样需要，否则超时一次全丢） */
    if (!cached && (i + 1) % BATCH === 0) {
      fs.writeFileSync(OUT_FILE, JSON.stringify(out));
      if (OUT_FILE === OUT) {
        fs.writeFileSync(CONFLICT_FILE, JSON.stringify(buildConflicts(out, fleet)));
        fs.writeFileSync(BODY_COUNTS_FILE, JSON.stringify(buildBodyCounts(out)));
      }
      writeProgress('batch');
      console.log(`  批 ${(i + 1) / BATCH} 完成：${i + 1}/${list.length}（命中 ${hits}，未命中 ${misses}，跳过电车 ${skippedTrams}，请求 ${reqCount}）`);
    }
  }

  fs.writeFileSync(OUT_FILE, JSON.stringify(out));
  const conflictList = OUT_FILE === OUT ? buildConflicts(out, fleet) : [];
  if (OUT_FILE === OUT) {
    fs.writeFileSync(CONFLICT_FILE, JSON.stringify(conflictList));
    fs.writeFileSync(BODY_COUNTS_FILE, JSON.stringify(buildBodyCounts(out)));
  }
  writeProgress('done');
  const elapsed = (Date.now() - startedAt) / 1000;
  const stats = {
    builtAt: new Date().toISOString(),
    out: path.relative(ROOT, OUT_FILE),
    total: list.length,
    hit: hits,
    miss: misses,
    hitRate: list.length ? +(hits / list.length * 100).toFixed(1) : 0,
    byLen,
    missList,
    rejected: rejectedList.length,
    rejectedList,
    fields,
    conflicts: conflictList.length,
    conflictFile: path.relative(ROOT, CONFLICT_FILE),
    skippedTrams,
    servedFromCache,
    requests: reqCount,
    rateMs: RATE,
    elapsedSec: +elapsed.toFixed(1),
    avgSecPerNo: list.length ? +(elapsed / list.length).toFixed(2) : 0,
  };
  fs.writeFileSync(path.join(CACHE_DIR, '_stats.json'), JSON.stringify(stats, null, 1));
  console.log('\n完成：', JSON.stringify({ total: stats.total, hit: stats.hit, miss: stats.miss, hitRate: stats.hitRate, requests: stats.requests, elapsedSec: stats.elapsedSec }, null, 0));
  console.log('按编号长度：', JSON.stringify(byLen));
  console.log('输出：', stats.out);
})();

module.exports = { parseResults, pickHit, toRecord };
