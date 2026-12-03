'use strict';
/**
 * 车队数据入库后校验（离线全量，秒级）
 *
 * 目的：不再靠「看起来对」，而是把每条「正确」拆成可机械判定、可复现的断言，
 * 每次改动后跑一遍，任何一条 ERROR 都不允许打包。
 *
 * 输入是页面真正内联的数据（data/_fleet-compact.json，由 build-web.js --dump-fleet 导出），
 * 不是中间文件——串号、丢简称、半条合并都发生在合并阶段。
 *
 * 交叉源：
 *   data/zone01-fleet.json  权威车辆档案（车型/底盘/车牌/车主/服役区间）
 *   data/fleet.json         旧车队库（busphoto/transphoto）
 *   data/cache/zone01/raw/  抓取时的原始结果页，用来反查「这个车牌在 zone01 到底是谁的」
 *
 * 用法：
 *   node tools/verify-fleet.js              全量校验，有 ERROR 时退出码 1
 *   node tools/verify-fleet.js --list 20    每类问题多列几条
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const P = (...a) => path.join(ROOT, ...a);
const readJSON = (p, d) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return d; } };

const fleetCompact = readJSON(P('data', '_fleet-compact.json'), null);
const z01 = readJSON(P('data', 'zone01-fleet.json'), {});
const oldFleet = readJSON(P('data', 'fleet.json'), { vehicles: {} }).vehicles || {};
const modelModes = readJSON(P('data', 'model-modes.json'), {});
const abbrMap = readJSON(P('data', 'abbr-map.json'), {});

if (!fleetCompact) {
  console.error('缺少 data/_fleet-compact.json，先跑：node tools/build-web.js --dump-fleet');
  process.exit(2);
}

const LIST = (() => {
  const i = process.argv.indexOf('--list');
  return i > -1 ? Number(process.argv[i + 1] || 20) : 5;
})();

/* ---------- 判据 ---------- */
/* 别家运营商：比利时境内另有 TEC / OTW / STIB-MIVB / NMVB-SNCV / SNCB，
   车号与 De Lijn 大量重叠，同号必是另一台车。 */
const OTHER_OPS = /^(stib|mivb|tec|otw|nmvb|sncv|sncb)\b/i;
/* 归类不了的车主：unknown / 遗产车 [erfgoed] / 带城市国家后缀 (PL-Poznań)、带括号的临时主体。
   这类一律不算 De Lijn 体系，宁可不收。 */
const BAD_OWNER = /(^unknown|erfgoed|^\[|\bPL-|^\(\s*(huur|rented|in contract|pis|s\.a))/i;
/* De Lijn 体系外的已知公司（承包商白名单由 zone01-fleet 里已核过的 operator 汇总而来） */
const whitelist = new Set(['De Lijn']);
for (const v of Object.values(z01)) {
  if (!v || !v.operator) continue;
  if (OTHER_OPS.test(v.operator) || BAD_OWNER.test(v.operator)) continue;
  whitelist.add(v.operator);
}
/* 车主串里的状态前缀：`(huur/rented) : X`、`(in contract:) X`、`(pis)` 是 zone01 标注这辆车
   当时是租用/代运营，前面的括号不是公司名。判归属前先剥掉，否则合法承包商会整批误判。 */
const stripOwnerPrefix = (s) => String(s || '').replace(/^\s*\([^)]*\)\s*:?\s*/, '').trim();
const isDeLijnOwner = (o) => {
  const s = stripOwnerPrefix(o);
  if (!s) return false;
  if (OTHER_OPS.test(s) || BAD_OWNER.test(s)) return false;
  if (/^de\s*lijn\b/i.test(s)) return true;
  return whitelist.has(s);
};

const TRAM_RE = /(urbos|hermelijn|albatros|pcc|cgta|flexity|t2000|bombardier|siemens|motor car|tram)/i;
const isTramModel = (m) => modelModes[m] === 'tram' || (modelModes[m] !== 'bus' && TRAM_RE.test(String(m || '')));

/* 车型归一后的合法形态：MAN 只允许 LC A##/NLC ##，Flexity 只允许 BBD 前缀。
   裸的 "MAN Lion's City"、"MAN A21" 说明归一漏了，页面上会同一个车型两种写法。 */
const MODEL_RULE = [
  { name: 'MAN Lion\'s City 未归一', re: /^MAN\s+(?:Lion's\s*City|A\d{2}|NL\d{3})/i, fix: /^(MAN\s+(?:LC|NLC)\b)/, sample: 'MAN LC A21 / MAN NLC 12E' },
  { name: 'Flexity 未归一', re: /^(?!BBD\b).*Flexity/i, fix: /^BBD\b/, sample: 'BBD Flexity 2' },
];

/* 旧式比利时牌照（001.P.6 / 0052.P / 6683.P）是 1990 年代及以前的号段，
   现役车队不可能还挂着；出现了说明取到了同号的老车。 */
const OLD_PLATE = /^\d{1,4}\.P\.?\d{0,2}$/i;
/* 比利时现行车牌：ABC-123 或 1-ABC-234 */
const BE_PLATE = /^([A-Z]{3}-\d{3}|\d-[A-Z]{3}-\d{3})$/;

const isoRe = /^\d{4}-\d{2}-\d{2}$/;
const TODAY = '2026-11-11';

/* ---------- 收集结果 ---------- */
const R = { error: [], warn: [], info: [] };
const err = (code, no, msg, detail) => R.error.push({ code, no, msg, detail });
const warn = (code, no, msg, detail) => R.warn.push({ code, no, msg, detail });

const rows = Object.entries(fleetCompact);
const stats = { total: rows.length, bus: 0, tram: 0, cid: 0, retired: 0, noModel: 0, noAbbr: 0, noOperator: 0 };
/* 来源维度：问题的处置方式完全不同。
   zone01 = 有权威档案，字段可信，出问题基本是解析或选取逻辑的锅；
   busphoto/transphoto 回落 = 没有权威档案，只靠照片站的车型/车牌，串号和过期都在这堆里。 */
const srcOf = (url) => {
  const u = String(url || '');
  if (/zone01\.be/.test(u)) return 'zone01';
  if (/transphoto/.test(u)) return 'transphoto';
  if (/busphoto|fotobus/.test(u)) return 'busphoto';
  return 'none';
};
const srcStats = { zone01: 0, transphoto: 0, busphoto: 0, none: 0 };
const errBySrc = { zone01: 0, transphoto: 0, busphoto: 0, none: 0 };

/* 车牌 → 车号，用于抓「同一车牌挂两辆车」 */
const plateSeen = new Map();
/* 车型 → 记录数，用于看归一后是否还有碎片化写法 */
const modelSeen = new Map();
/* (车型||底盘) → 该组合下出现过的简称，用于抓「同车两个简称」的串号 */
const abbrGroups = new Map();

for (const [no, r] of rows) {
  const [model, plate, , , depot, , did, kind, , status, chassis, operator, from, to, abbr] = r;
  const modelStr = String(model || '').trim();
  const plateStr = String(plate || '').trim();
  const opStr = String(operator || '').trim();
  const src = srcOf(r[2]);
  srcStats[src]++;
  if (kind === 3) stats.tram++; else if (kind === 2) stats.cid++; else stats.bus++;
  /* 循环内包一层，让每条问题自动带上来源，便于判断「该修解析」还是「该删记录」 */
  const e = (code, msg, detail) => { R.error.push({ code, no, msg, detail, src }); errBySrc[src]++; };
  const w = (code, msg, detail) => R.warn.push({ code, no, msg, detail, src });
  if (!modelStr) { stats.noModel++; w('E1', '车型为空', { did, depot }); }
  if (!String(abbr || '').trim()) { stats.noAbbr++; }
  if (!opStr && !(did === 0)) { stats.noOperator++; }

  /* --- 运营商归属 --- */
  if (opStr) {
    const bare = stripOwnerPrefix(opStr);
    if (OTHER_OPS.test(bare)) e('A1', `别家运营商：${opStr}`, { model: modelStr, plate: plateStr });
    else if (BAD_OWNER.test(bare)) e('A2', `车主不可归类：${opStr}`, { model: modelStr });
    else if (!isDeLijnOwner(opStr)) w('A3', `车主不在已知名单：${opStr}`, { model: modelStr });
  }

  /* --- 车辆方式 --- */
  if (kind === 3 && modelStr && modelModes[modelStr] === 'bus') e('B1', `标为电车但车型是公交：${modelStr}`);
  if (kind === 1 && modelStr && isTramModel(modelStr)) e('B2', `标为公交但车型是电车：${modelStr}`);

  /* --- 车型归一 --- */
  for (const rule of MODEL_RULE) {
    if (modelStr && rule.re.test(modelStr) && !rule.fix.test(modelStr)) {
      e('C1', `${rule.name}：${modelStr}`, { 应为: rule.sample });
      break;
    }
  }
  /* 车型与底盘同名：zone01 原始档案里就这样填（如 Van Hool A12），
     不改显示值，只记数——真正要看的是「底盘填成了别的车型」。 */
  if (modelStr && chassis && String(chassis).trim() === modelStr) stats.sameChassis = (stats.sameChassis || 0) + 1;

  /* --- 简称 --- */
  const abbrStr = String(abbr || '').trim();
  if (!abbrStr && modelStr) w('C3', `简称缺失：${modelStr}`);
  /* 不再拿「车型 → 全站唯一简称」比对：同一车型的不同底盘可以合法地用不同简称
     （如 Jonckheere Transit 2000 按底盘分 B7R / L94 / B10B）。
     改成检查「同一车型 + 同一底盘」下简称是否唯一——那才是串号的标志。 */
  if (abbrStr) {
    const gk = `${modelStr}||${String(chassis || '').trim()}`;
    if (!abbrGroups.has(gk)) abbrGroups.set(gk, []);
    abbrGroups.get(gk).push({ no, abbr: abbrStr, src, model: modelStr });
  }

  /* --- 日期 --- */
  if (from && !isoRe.test(from)) e('D1', `起始日期格式非法：${from}`);
  if (to && !isoRe.test(to)) e('D2', `结束日期格式非法：${to}`);
  if (from && to && to < from) e('D3', `结束早于开始：${from} → ${to}`);
  if (to && to < TODAY) {
    stats.retired++;
    if (status === 'in') e('D4', `已过期(${to})却标为在役`);
    else w('D5', `已过期仍在库：${to}`, { model: modelStr, status });
  }
  if (!from && opStr) w('D6', '起始日期缺失', { model: modelStr });

  /* --- 车牌 --- */
  if (plateStr) {
    if (OLD_PLATE.test(plateStr)) w('E2', `旧式牌照（疑似同号老车）：${plateStr}`, { model: modelStr, from });
    else if (!BE_PLATE.test(plateStr)) w('E3', `车牌格式非现行比利时牌：${plateStr}`);
    const k = plateStr.toUpperCase();
    if (plateSeen.has(k)) w('E4', `车牌重复：${plateStr} 同时挂在 ${plateSeen.get(k)}`);
    else plateSeen.set(k, no);
  }

  if (modelStr) modelSeen.set(modelStr, (modelSeen.get(modelStr) || 0) + 1);
}

/* ---------- 交叉校验：车牌在 zone01 到底属谁 ---------- */
/* 抓取时的原始结果页全部落盘在 cache/zone01/raw，可以直接反查车牌归属，
   不用再发请求。做法：把每页每条历史段的 (车牌 → 车号/车主) 收全，建反查索引。 */
const plateOwner = new Map();
/* zhid → 该车在档案里挂过的所有车号。用于验「记录的车号是不是这台车的号」。
   比车牌更本质：车牌会换发，车号也会回收，但一台车的档案里必然出现过它自己的号。 */
const zhidNos = new Map();
const rawDir = P('data', 'cache', 'zone01', 'raw');
if (fs.existsSync(rawDir)) {
  const { parseResults } = require('./zone01-fleet.js');
  for (const f of fs.readdirSync(rawDir)) {
    if (!f.endsWith('.html') || f.startsWith('_detail')) continue;
    let p;
    try { p = parseResults(fs.readFileSync(path.join(rawDir, f), 'utf8')); } catch (e) { continue; }
    for (const row of p.rows) {
      if (row.zhid) {
        if (!zhidNos.has(row.zhid)) zhidNos.set(row.zhid, new Set());
        for (const h of row.hist) {
          const b = String(h.busnr || '').trim();
          if (b) zhidNos.get(row.zhid).add(b);
        }
      }
      for (const h of row.hist) {
        const pl = String(h.plate || '').trim().toUpperCase();
        if (!pl) continue;
        if (!plateOwner.has(pl)) plateOwner.set(pl, []);
        plateOwner.get(pl).push({ zhid: row.zhid, busnr: String(h.busnr || '').trim(), owner: h.owner || '', from: h.from || '', to: h.to || '' });
      }
    }
  }
}
let crossChecked = 0;
/* C4：同一「车型 + 底盘」下不应出现两个不同简称。出现即说明至少有一条是串号的
   （旧库简称按车号区间批量套用，边界车会串到隔壁车型）。全站当前应只剩 MB O305 一组待定。 */
let abbrConflictGroups = 0;
for (const [gk, list] of abbrGroups) {
  const set = new Set(list.map((x) => x.abbr));
  if (set.size < 2) continue;
  abbrConflictGroups++;
  const [model, chassis] = gk.split('||');
  const who = [...set].join(' / ');
  for (const x of list) {
    R.warn.push({
      code: 'C4', no: x.no, src: x.src,
      msg: `同车型同底盘两个简称：${who}`,
      detail: { 车型: model, 底盘: chassis || '(空)', 本车: x.abbr, 同组共: set.size },
    });
  }
}
const crossErr = (code, no, msg, detail, src) => { R.error.push({ code, no, msg, detail, src }); errBySrc[src]++; };
/* G：记录的车号必须在这台车（zhid）的档案里出现过。
   车号被回收、车辆转手换号都会让「号」和「车」错配，
   实测 330682 挂的档案 H16928 其实是 330882 的车——车牌反查查不出这种错，只有比对车号才看得见。 */
let zhidChecked = 0;
for (const [no, r] of rows) {
  const m = /bus\/([A-Za-z0-9]+)/.exec(String(r[2] || ''));
  if (!m || !zhidNos.has(m[1])) continue;
  zhidChecked++;
  const set = zhidNos.get(m[1]);
  if (!set.has(String(no).trim())) {
    crossErr('G1', no, `车号与档案不符：档案 ${m[1]} 挂过的号是 ${[...set].slice(0, 4).join(' / ')}`, { 车型: r[0] }, srcOf(r[2]));
  }
}
for (const [no, r] of rows) {
  const plate = String(r[1] || '').trim().toUpperCase();
  if (!plate || !plateOwner.has(plate)) continue;
  crossChecked++;
  const src = srcOf(r[2]);
  const cands = plateOwner.get(plate);
  /* 车牌在 zone01 有档案：必须存在一条「车号就是这个号 且 属 De Lijn 体系」的记录 */
  const self = cands.filter((c) => c.busnr === String(no).trim());
  if (!self.length) {
    const who = cands.map((c) => `${c.busnr || '无号'}/${stripOwnerPrefix(c.owner) || '无主'}`).slice(0, 3).join(' | ');
    crossErr('F1', no, `车牌 ${plate} 在 zone01 不属于本号：${who}`, { 本地车型: r[0] }, src);
    continue;
  }
  if (!self.some((c) => isDeLijnOwner(c.owner))) {
    const owners = [...new Set(self.map((c) => stripOwnerPrefix(c.owner)))];
    const who = owners.slice(0, 3).join(' | ');
    /* 分三级，不能一律当错：
       ① [erfgoed] 遗产车 / 车主为空 → 确定不能用（前者是博物馆车，后者无从验证）；
       ② TEC/STIB/MIVB/NMVB 等别家 → 确定是另一家公司的同号车；
       ③ 其余公司名 → 多半是 De Lijn 的承包商（Van Rompaye / Cars Lux / De Meibloem…），
          只是白名单还没收录，无法从数据上证伪，列 WARN 待人工确认一次。 */
    if (owners.some((o) => /erfgoed/i.test(o))) {
      crossErr('F4', no, `车牌 ${plate} 对应遗产车：${who}`, { 本地车型: r[0] }, src);
    } else if (!owners.some((o) => o)) {
      crossErr('F3', no, `车牌 ${plate} 车主为空，无法验证归属`, { 本地车型: r[0] }, src);
    } else if (owners.some((o) => OTHER_OPS.test(o))) {
      crossErr('F2', no, `车牌 ${plate} 在 zone01 属别家：${who}`, { 本地车型: r[0] }, src);
    } else {
      warn('F5', no, `车牌 ${plate} 车主待确认（疑似承包商）：${who}`, { 本地车型: r[0], src });
    }
  }
}

/* ---------- 输出 ---------- */
const byCode = {};
for (const x of [...R.error, ...R.warn]) byCode[x.code] = (byCode[x.code] || 0) + 1;
const codeName = {
  A1: '别家运营商', A2: '车主不可归类', A3: '车主不在名单',
  B1: '电车/公交方式错标(电车码)', B2: '电车/公交方式错标(公交码)',
  C1: '车型未归一', C2: '车型与底盘相同', C3: '简称缺失', C4: '同车型同底盘简称冲突',
  D1: '起始日期非法', D2: '结束日期非法', D3: '结束早于开始', D4: '过期却标在役', D5: '过期仍在库', D6: '起始日期缺失',
  E1: '车型为空', E2: '旧式牌照', E3: '车牌格式异常', E4: '车牌重复',
  F1: '车牌不属于本号', F2: '车牌属别家运营商', F3: '车主为空无法验证', F4: '对应遗产车', F5: '车主待确认(疑似承包商)', G1: '车号与档案不符',
};

const line = (s) => console.log(s);
line('');
line('══ 车队数据体检 ' + TODAY + ' ══');
line(`内联记录 ${stats.total}（公交 ${stats.bus} / 电车 ${stats.tram} / 聚合 ${stats.cid}）`);
line(`来源：zone01 权威档案 ${srcStats.zone01} · transphoto 电车 ${srcStats.transphoto} · busphoto 照片库 ${srcStats.busphoto} · 无链接 ${srcStats.none}`);
line(`ERROR 分布：zone01 ${errBySrc.zone01} · transphoto ${errBySrc.transphoto} · busphoto ${errBySrc.busphoto} · none ${errBySrc.none}`);
line(`已过期仍在库 ${stats.retired} · 车型为空 ${stats.noModel} · 简称空 ${stats.noAbbr} · 无车主 ${stats.noOperator} · 车型=底盘 ${stats.sameChassis || 0}`);
line(`车牌反查覆盖 ${crossChecked} 条 · 车号比对 ${zhidChecked} 条（zone01 原始页命中率 ${(crossChecked / stats.total * 100).toFixed(1)}%）`);
line('');

const dump = (arr, title) => {
  if (!arr.length) return;
  line(`── ${title}（${arr.length}）──`);
  const grouped = {};
  for (const x of arr) (grouped[x.code] = grouped[x.code] || []).push(x);
  for (const code of Object.keys(grouped).sort()) {
    const list = grouped[code];
    const srcMix = {};
    for (const x of list) srcMix[x.src] = (srcMix[x.src] || 0) + 1;
    line(`  [${code}] ${codeName[code] || code}：${list.length} 条  ${JSON.stringify(srcMix)}`);
    for (const x of list.slice(0, LIST)) {
      line(`        ${x.no.padEnd(8)} ${x.msg}${x.detail ? '  ' + JSON.stringify(x.detail) : ''}`);
    }
    if (list.length > LIST) line(`        … 另有 ${list.length - LIST} 条`);
  }
  line('');
};
dump(R.error, '必须修（ERROR）');
dump(R.warn, '需人工确认（WARN）');

/* 车型碎片化：同一底盘代号出现多种写法，说明归一没覆盖全 */
const manLike = [...modelSeen.entries()].filter(([m]) => /MAN/i.test(m)).sort((a, b) => b[1] - a[1]);
line(`── 车型写法抽样（MAN 共 ${manLike.length} 种写法）──`);
for (const [m, n] of manLike.slice(0, 12)) line(`    ${String(n).padStart(4)}  ${m}`);
line('');
/* ---------- 隔离清单 ----------
   查到明确错误时，把这些车号写进 data/_quarantine.json，构建阶段直接跳过，
   从而「不进库」而不是「进库后再删」。三条约束：
     1) 不改源数据（fleet.json / zone01-fleet.json 保持原样，随时可回滚）；
     2) 每条都带原因和证据，人能看懂为什么被挡；
     3) 只增不改——已隔离的号再跑也不会被悄悄放回来，除非人工删条目。 */
if (process.argv.includes('--write-quarantine') && R.error.length) {
  const qPath = P('data', '_quarantine.json');
  const prev = readJSON(qPath, { items: [] });
  const map = new Map((prev.items || []).map((x) => [String(x.no), x]));
  let added = 0;
  for (const x of R.error) {
    const key = String(x.no).trim();
    if (map.has(key)) continue;
    map.set(key, {
      no: key,
      code: x.code,
      name: codeName[x.code] || x.code,
      reason: x.msg,
      detail: x.detail || null,
      src: x.src,
      at: TODAY,
    });
    added++;
  }
  const out = {
    at: new Date().toISOString(),
    note: '体检发现明确错误的车号，构建时跳过。删掉对应条目即可恢复。',
    total: map.size,
    items: [...map.values()].sort((a, b) => String(a.no).localeCompare(String(b.no), undefined, { numeric: true })),
  };
  fs.writeFileSync(qPath, JSON.stringify(out, null, 1));
  line(`已写入隔离清单 ${path.relative(ROOT, qPath)}：新增 ${added} 条，累计 ${map.size} 条`);
  line('');
}
line(`结论：ERROR ${R.error.length} · WARN ${R.warn.length} · ${R.error.length ? '不通过，禁止打包' : '通过'}`);
process.exit(R.error.length ? 1 : 0);
