(async () => {
  const errs = [];
  const guard = (tag, fn) => { try { return fn(); } catch (e) { errs.push(tag + ': ' + e.message); return null; } };
  const sum = {};
  for (const src of ['tec', 'stib', 'sncb']) {
    const L = (window.SOURCES[src] || {}).lines || {};
    const withSeq = Object.values(L).filter((l) => (l[2] || []).length && (l[2][0][1] || []).length >= 2);
    sum[src] = { lines: Object.keys(L).length, withSeq: withSeq.length,
      maxStops: Math.max(0, ...withSeq.map((l) => (l[2][0][1] || []).length)),
      sample: Object.entries(L).filter(([, l]) => (l[2] || []).length).slice(0, 2)
        .map(([id, l]) => ({ id, nr: l[0], dest: l[2][0][0], n: (l[2][0][1] || []).length, type: l[3] })) };
  }
  /* 真实线路的方式徽标：STIB 地铁红 / 有轨蓝 / TEC 公交绿 / SNCB 火车紫 */
  const badges = guard('badges', () => {
    const pick = (src, pred) => {
      const e = Object.entries(window.SOURCES[src].lines).find(([, l]) => pred(l));
      return e ? { id: e[0], nr: e[1][0], type: e[1][3], style: modeBadgeStyle(e[0], src) } : null;
    };
    return {
      tecBus: pick('tec', (l) => Number(l[3]) === 3),
      stibMetro: pick('stib', (l) => Number(l[3]) === 1),
      stibTram: pick('stib', (l) => Number(l[3]) === 0),
      sncbTrain: pick('sncb', (l) => Number(l[3]) === 2),
    };
  });
  /* seqUnion 在非 De Lijn 源上必须直接返回本方向站序，不做同号合并 */
  const union = guard('seqUnion', () => {
    const e = Object.entries(window.SOURCES.stib.lines).find(([, l]) => (l[2] || []).length);
    const od = DATA, os = SRC;
    DATA = window.SOURCES.stib; SRC = 'stib';
    seqCache.clear();
    const own = (e[1][2][0][1] || []).length;
    const got = seqUnion(e[0], 0).length;
    seqCache.clear(); DATA = od; SRC = os;
    return { id: e[0], own, got, ok: own === got };
  });
  /* 线路详情页：切到 SNCB 后站序能取到、方向条能画、把手条是中文城市 + 徽标 */
  const sncbView = guard('sncb line view', () => {
    const e = Object.entries(window.SOURCES.sncb.lines).find(([, l]) => (l[2] || []).length && (l[2][0][1] || []).length >= 4);
    setDetailSource('sncb');
    seqCache.clear();
    const seq = lineSeqOf(e[0], 0);
    guard('drawLine', () => drawLine(e[0], 0));
    guard('head', () => drawerHeadLine({ lineId: e[0], nr: e[1][0], dir: 0 }));
    const t = document.getElementById('drawer-toggle');
    return { id: e[0], nr: e[1][0], seqLen: seq.length, firstStop: (window.SOURCES.sncb.stops[seq[0]] || [])[0] || '',
      lastStop: (window.SOURCES.sncb.stops[seq[seq.length - 1]] || [])[0] || '',
      head: t.textContent, city: (t.querySelector('.dh-city') || {}).textContent || '',
      nrBadge: (t.querySelector('.dh-ln') || {}).textContent || '' };
  });
  return { sum, badges, union, sncbView, errors: errs };
})()
