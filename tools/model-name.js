'use strict';
/**
 * 车型名归一（只在「原值 → 规范写法」这一层做，不猜车型）
 *
 * 用户定的规则：
 *   1. 品牌统一：MAN / MB（Mercedes-Benz）/ VDL / Van Hool / IVECO / VOLVO / SCANIA / IRIZAR / HIGER
 *   2. MAN Lion's City 分两代，看型号标识的形态：
 *        A21 / A23 / A37 / A47  这类「A + 两位数字」 → 第一代 Lion's City，写法 MAN LC A21，简称 A21
 *        12C / 12E / 18C / 18E / 10E 这类「两位数字 + 字母」 → New Lion's City，写法 MAN NLC 12E，简称 12E
 *      12 EH / 18 EH（EfficientHybrid）算对应柴油型号的混动版，写 MAN NLC 12C H，简称 12C
 *   3. 有轨电车：Bombardier Flexity 2 → BBD Flexity 2 / BBD；Siemens MGT6-x → MGT6；PCC → PCC
 *
 * 判定顺序：body 里的显式型号 > body 的 EH 标记 > body 的 A 系 > chassis 里的显式型号 > 代号兜底。
 * 代号（NL283/NG544…）只在前面全部拿不到时兜底，因为同一代号在不同批次的 zone01 记录里
 * 出现过互相矛盾的写法（NL280 既是 A21 又被写成 12C），不能当主依据。
 */

const MAN_NLC = ['10E', '12C', '12E', '18C', '18E'];
const MAN_LC = ['A21', 'A23', 'A37', 'A47'];

/* 兜底代号 → 型号。故意留空不确定的，宁可返回 null 让人工看 */
const MAN_CODE = {
  NL273: 'A21', NL283: 'A21', NL293: 'A47',
  NG323: 'A23',
  NL326: '12E', NG544: '18E', NG330: '18C', NG374: '18E',
  NL367: '12E', NL370: '12E', NL380: '12C',
};

function squeeze(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function pickToken(text, list) {
  for (const t of list) {
    const re = new RegExp('(^|[^A-Za-z0-9])' + t + '([^A-Za-z0-9]|$)', 'i');
    if (re.test(text)) return t;
  }
  return '';
}

/** MAN Lion's City 系列；不是该系列返回 null */
function manLcNorm(body, chassis) {
  const b = squeeze(body);
  const c = squeeze(chassis);
  if (!/^MAN\b/i.test(b) && !/^MAN\b/i.test(c)) return null;
  if (!/Lion'?s\s*City/i.test(b + ' ' + c)) return null;

  /* 1. body 显式新款型号 */
  let t = pickToken(b, MAN_NLC);
  if (t) return { body: 'MAN NLC ' + t, abbr: t };

  /* 2. body 的 EH（EfficientHybrid）—— 归到对应柴油型号的混动版 */
  if (/\b12\s*EH\b/i.test(b)) return { body: 'MAN NLC 12C H', abbr: '12C' };
  if (/\b18\s*EH\b/i.test(b)) return { body: 'MAN NLC 18C H', abbr: '18C' };

  /* 3. body 显式 A 系 */
  t = pickToken(b, MAN_LC);
  if (t) return { body: 'MAN LC ' + t, abbr: t };

  /* 3.5 body 只写 Lion's City G / M：G=铰接、M=短版，仍需 chassis 佐证，先记下 */
  const shape = /\bLion'?s\s*City\s*(G|M)\b/i.exec(b);

  /* 4. chassis 显式型号（新款的写法优先，因为 12C/12E 这类更具体） */
  t = pickToken(c, MAN_NLC);
  if (t) return { body: 'MAN NLC ' + t, abbr: t };
  t = pickToken(c, MAN_LC);
  if (t) return { body: 'MAN LC ' + t, abbr: t };

  /* 5. chassis 代号兜底 */
  const m = /\b(NL|NG)\s?(\d{3})\b/i.exec(c);
  if (m) {
    const model = MAN_CODE[(m[1] + m[2]).toUpperCase()];
    if (model) {
      return MAN_NLC.includes(model)
        ? { body: 'MAN NLC ' + model, abbr: model }
        : { body: 'MAN LC ' + model, abbr: model };
    }
  }

  /* 6. 只有车身形态（G/M），没有型号：G 按 18m 铰接（A23），M 按 12m 短版（A21） */
  if (shape) {
    const model = shape[1].toUpperCase() === 'G' ? 'A23' : 'A21';
    return { body: 'MAN LC ' + model, abbr: model };
  }
  return null;
}

/** 有轨电车固定写法（只统一品牌大小写与简称，不改型号变体名） */
const TRAM_FIX = {
  'Bombardier Flexity 2': ['BBD Flexity 2', 'BBD'],
  'BBD Flexity 2': ['BBD Flexity 2', 'BBD'],
  'Siemens MGT6-2': ['SIEMENS MGT6-2', 'MGT6'],
  'Siemens MGT6-2A': ['SIEMENS MGT6-2A', 'MGT6'],
  'Siemens MGT6-2B': ['SIEMENS MGT6-2B', 'MGT6'],
  'BN PCC Gent': ['BN PCC Gent', 'PCC'],
  'BN PCC Gent (modernised)': ['BN PCC Gent mod', 'PCC'],
  'PCC': ['PCC', 'PCC'],
  'PCC mod': ['PCC mod', 'PCC'],
};

/**
 * 主入口：给 body（+ 可选 chassis）返回 { body, abbr }，判不了返回 null
 * @param {string} body 车型原值
 * @param {string} chassis 底盘/代号原值，可空
 */
function normModel(body, chassis) {
  const b = squeeze(body);
  if (!b) return null;

  const man = manLcNorm(b, chassis);
  if (man) return man;

  if (TRAM_FIX[b]) return { body: TRAM_FIX[b][0], abbr: TRAM_FIX[b][1] };

  /* 大小写/空格不规范的 Siemens、Bombardier 电车名 */
  const tram = /^(siemens\s+)?mgt\s?6[- ]?(\d[a-z]?)$/i.exec(b);
  if (tram) {
    const v = 'MGT6-' + tram[2].toUpperCase();
    return { body: 'SIEMENS ' + v, abbr: 'MGT6' };
  }
  if (/^bombardier\s+flexity\s*2$/i.test(b)) return { body: 'BBD Flexity 2', abbr: 'BBD' };

  return null;
}

module.exports = { normModel, manLcNorm, TRAM_FIX, MAN_NLC, MAN_LC, MAN_CODE };
