(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const errs = [];
  const guard = (tag, fn) => { try { return fn(); } catch (e) { errs.push(tag + ': ' + e.message); return null; } };
  const $id = (id) => document.getElementById(id);
  const cs = (el) => el ? getComputedStyle(el) : null;

  /* 1. 左上角标题 */
  const top = { srcBtn: ($id('src-btn-lb') || {}).textContent || '', allLabel: ALL_LABEL };

  /* 2. 来源色 / 方式色 */
  const colors = guard('colors', () => ({
    src: { sncb: srcColorStyle('sncb'), delijn: srcColorStyle('delijn'), tec: srcColorStyle('tec'), stib: srcColorStyle('stib') },
    mode: (() => {
      const d = window.SOURCES.delijn, out = {};
      const rt = { bus: 3, tram: 0, metro: 1, train: 2 };
      for (const [m, n] of Object.entries(rt)) {
        const id = 'ZZB_' + m;
        d.lines[id] = ['X', 'A|B', [], n];
        out[m] = withData('delijn', () => modeBadgeStyle(id, 'delijn'));
        delete d.lines[id];
      }
      return out;
    })(),
  }));

  /* 3. Oostende 5 路畸形方向标签已清理，几何 to 同步归一 */
  const dl = window.SOURCES.delijn;
  const stene = {
    dest: dl.lines['5059'][1],
    dir0: dl.lines['5059'][2][0][0],
    routeTos: (window.ROUTES['5|OO'] || []).map((x) => x.to),
    hasArrow: />/.test(dl.lines['5059'][1]),
    /* 清理后的终点必须是该方向站序里真实存在的站名 */
    destIsRealStop: (dl.lines['5059'][2][0][1] || [])
      .some((id) => String((dl.stops[String(id)] || [])[0] || '') === dl.lines['5059'][2][0][0]),
  };

  /* 4. STIB 官方 GTFS stop_times 反推出的站序 */
  const stibSeq = ((window.SOURCES.stib.lines['1'] || [])[2] || []).map((d) => ({ dest: d[0], stops: (d[1] || []).length }));
  const stibTotal = Object.values(window.SOURCES.stib.lines).filter((l) => (l[2] || []).length).length;

  /* 5. 线路搜索结果页：无状态栏、城市在左、徽标实底白字、把手条单位「项」 */
  const prev = { mode, q: $id('q').value, ui: UI_SRC, src: SRC, data: DATA };
  UI_SRC = 'all'; renderSrcTabs();
  mode = 'line'; $id('q').value = '49';
  guard('run line 49', () => run(false));
  const outEl = $id('out');
  const lineCards = [...outEl.querySelectorAll('.cand.line-cand')].slice(0, 4).map((b) => {
    const hd = b.querySelector('.cand-hd'), c = hd && hd.children[0], n = hd && hd.children[1];
    return { city: c && c.textContent, cityColor: cs(c) && cs(c).color, cityFirst: hd && hd.children[0] === c,
      nr: n && n.textContent, nrBg: cs(n) && cs(n).backgroundColor, nrFg: cs(n) && cs(n).color,
      sub: (b.querySelector('.sub') || {}).textContent };
  });
  const statusBars = outEl.querySelectorAll('.statusbar').length;
  guard('drawerHeadList', () => drawerHeadList('49'));
  const headText = $id('drawer-toggle').textContent;
  const headUnitOk = /项/.test(headText) && !/辆/.test(headText);

  /* 6. 联想：右侧城市/车型仍在，颜色表来源，不再有运营商文字徽标 */
  mode = 'line'; $id('q').value = '49';
  guard('sug line', () => sugRender());
  const sugLine = [...document.querySelectorAll('#sug .sug-row.line')].slice(0, 4).map((r) => {
    const c = r.querySelector('.c');
    return { city: c && c.textContent, color: cs(c) && cs(c).color, nr: (r.querySelector('.lc') || {}).textContent };
  });
  mode = 'stop'; $id('q').value = 'Gare du Midi';
  guard('sug stop', () => sugRender());
  const sugStop = [...document.querySelectorAll('#sug .sug-row.stop')].slice(0, 3).map((r) => {
    const s = r.querySelector('.s');
    return { city: s && s.textContent, color: cs(s) && cs(s).color, extraBadge: !!r.querySelector('.c') };
  });
  guard('sugClose', () => sugClose());

  /* 7. 线路页把手条：中文城市 + 线路号，不写终点 */
  let drawerHead = null;
  const l49 = guard('linesByNr 49', () => linesByNr('49')) || [];
  if (l49.length) {
    guard('setDetailSource', () => setDetailSource(l49[0].src));
    guard('drawerHeadLine', () => drawerHeadLine({ lineId: l49[0].lineId, nr: l49[0].nr, dir: 0 }));
    const t = $id('drawer-toggle');
    const c = t.querySelector('.dh-city'), n = t.querySelector('.dh-ln');
    drawerHead = { text: t.textContent, city: c && c.textContent, cityColor: cs(c) && cs(c).color,
      nr: n && n.textContent, nrBg: cs(n) && cs(n).backgroundColor, nrFg: cs(n) && cs(n).color,
      hasDir: !!t.querySelector('.dh-dir'), src: SRC };
  }

  /* 8. 对向车判定：合成一条往返折返线 + 一个「另一方向终点不同」的反例 */
  const incoming = guard('incoming synthetic', () => {
    const d = window.SOURCES.delijn;
    const put = (id, v) => { d.stops[id] = v; };
    put('ZZ_A', ['Alpha Station', 'Test', 51.0, 4.0]);
    put('ZZ_B', ['Beta', 'Test', 51.01, 4.01]);
    put('ZZ_C', ['Gamma', 'Test', 51.02, 4.02]);
    put('ZZ_D', ['Delta Station', 'Test', 51.03, 4.03]);
    put('ZZ_E', ['Omega Station', 'Test', 52.5, 6.0]);
    d.lines.ZZTEST = ['ZZ9', 'Alpha Station|Delta Station',
      [['Delta Station', ['ZZ_A', 'ZZ_B', 'ZZ_C', 'ZZ_D']],
       ['Alpha Station', ['ZZ_D', 'ZZ_C', 'ZZ_B', 'ZZ_A']]], 3];
    const od = DATA, os = SRC;
    DATA = d; SRC = 'delijn';
    seqCache.clear();
    const now = Math.floor(Date.now() / 1000);
    const rows = [
      { no: '1', lineId: 'ZZTEST', dest: 'Alpha Station', terminus: 'ZZ_A', termTime: now + 600 },
      { no: '2', lineId: 'ZZTEST', dest: 'Gamma', terminus: 'ZZ_C', termTime: now + 300 },        // 区间车
      { no: '3', lineId: 'ZZTEST', dest: 'Delta Station', terminus: 'ZZ_D', termTime: now + 900 }, // 同向车
      { no: '4', lineId: 'OTHER', dest: 'Alpha Station', terminus: 'ZZ_A', termTime: now + 700 },  // 别线
    ];
    const good = incomingRows(rows, 'ZZTEST', 0).map((r) => r.no);
    /* 把另一方向的终点改成远处另一个城市：前置条件不成立 → 整组不出现 */
    d.lines.ZZTEST[2][1] = ['Omega Station', ['ZZ_D', 'ZZ_C', 'ZZ_B', 'ZZ_E']];
    seqCache.clear();
    const bad = incomingRows(rows, 'ZZTEST', 0).map((r) => r.no);
    delete d.lines.ZZTEST;
    for (const k of ['ZZ_A', 'ZZ_B', 'ZZ_C', 'ZZ_D', 'ZZ_E']) delete d.stops[k];
    seqCache.clear();
    DATA = od; SRC = os;
    return { turnbackOk: good, noTurnback: bad };
  });

  /* 还原现场 */
  mode = prev.mode; $id('q').value = prev.q; UI_SRC = prev.ui;
  DATA = prev.data; SRC = prev.src; renderSrcTabs();
  guard('sugClose2', () => sugClose());
  await wait(80);
  return { top, colors, stene, stibSeq, stibTotal, lineCards, statusBars, headText, headUnitOk,
    sugLine, sugStop, drawerHead, incoming, errors: errs };
})()
