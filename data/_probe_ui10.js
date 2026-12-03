(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const errs = [];
  const guard = (tag, fn) => { try { return fn(); } catch (e) { errs.push(tag + ': ' + e.message); return null; } };
  const $id = (id) => document.getElementById(id);
  const cs = (el) => el ? getComputedStyle(el) : null;
  const prev = { mode, q: $id('q').value, ui: UI_SRC, src: SRC, data: DATA };

  /* 1. 字体不要描边：联想右侧城市/车型文字不能有 text-stroke / text-shadow */
  UI_SRC = 'all'; renderSrcTabs();
  mode = 'stop'; $id('q').value = 'Oostende';
  guard('sug Oostende', () => sugRender());
  const stroke = [...document.querySelectorAll('#sug .sug-row .s, #sug .sug-row .c')].slice(0, 8).map((el) => {
    const c = cs(el);
    return { text: el.textContent, color: c && c.color,
      stroke: c && (c.webkitTextStrokeWidth || c.getPropertyValue('-webkit-text-stroke-width')),
      shadow: c && c.textShadow };
  });
  const strokeBad = stroke.filter((x) => (x.stroke && x.stroke !== '0px' && x.stroke !== '')
    || (x.shadow && x.shadow !== 'none'));
  const labels = guard('cityOrSrc', () => ({
    delijn: cityOrSrc('delijn', 'Oostende'), stib: cityOrSrc('stib', ''),
    tec: cityOrSrc('tec', ''), sncb: cityOrSrc('sncb', ''), cls: srcTextCls('delijn'),
    hasYellowCls: typeof document !== 'undefined' ? !!document.querySelector('.srcc-yellow') : false,
  }));
  guard('sugClose1', () => sugClose());

  /* 2. 联想同城市同名站必须合并成一行 */
  mode = 'stop'; $id('q').value = 'GARE CENTRALE';
  guard('sug gare centrale', () => sugRender());
  const sugStops = [...document.querySelectorAll('#sug .sug-row.stop')].map((r) => ({
    name: (r.querySelector('.t') || {}).textContent || '',
    city: (r.querySelector('.s') || {}).textContent || '',
  }));
  const seen = new Map();
  for (const r of sugStops) { const k = r.name + '|' + r.city; seen.set(k, (seen.get(k) || 0) + 1); }
  const dupRows = [...seen.entries()].filter(([, n]) => n > 1);
  guard('sugClose2', () => sugClose());

  /* 3. 候选站点页：绿框里的标题/状态栏删掉、副标题无双点、城市/运营商按来源染色 */
  mode = 'stop'; $id('q').value = 'gare';
  guard('run gare', () => run(false));
  await wait(60);
  const outEl = $id('out');
  const cands = [...outEl.querySelectorAll('.cand')].slice(0, 4).map((b) => {
    const lab = b.querySelector('.sub .srccity');
    return { name: b.textContent.split('\n')[0].trim().slice(0, 40),
      sub: (b.querySelector('.sub') || {}).textContent || '',
      label: lab && lab.textContent, color: cs(lab) && cs(lab).color };
  });
  const boxes = { viewhead: outEl.querySelectorAll('.viewhead').length,
    statusbar: outEl.querySelectorAll('.statusbar').length,
    doubleDot: /·\s*·/.test(outEl.innerHTML),
    srcmini: outEl.querySelectorAll('.srcmini').length };

  /* 4. 官方几何：按 shape_pt_sequence 拼接后不应再有横穿地图的长直线 */
  const geom = {};
  for (const src of ['tec', 'stib']) {
    const d = window.SOURCES[src], ls = d.lineShapes || {}, sh = d.shapes || {};
    const keys = Object.keys(sh);
    let maxJump = 0, longSegs = 0, checked = 0;
    for (const k of keys) {
      const p = sh[k];
      for (let i = 1; i < p.length; i++) {
        const A = p[i - 1], B = p[i], R = 111320, m = ((A[0] + B[0]) / 2) * Math.PI / 180;
        const dd = Math.hypot((A[0] - B[0]) * R, (A[1] - B[1]) * R * Math.cos(m));
        if (dd > maxJump) maxJump = dd;
        if (dd > 1500) longSegs += 1;
      }
      checked += 1;
      if (checked >= 120) break;
    }
    geom[src] = { lines: Object.keys(ls).length, shapes: keys.length, checked,
      maxJumpM: Math.round(maxJump), longSegs };
  }
  /* TEC 6 路（FLENU Ancienne Gare）与 STIB 地铁 1/5：站序和几何都取得到 */
  const tec6 = guard('tec 6', () => {
    const d = window.SOURCES.tec;
    const l = d.lines['H1006-23898'];
    return { nr: l[0], dirs: (l[2] || []).map((x) => [x[0], (x[1] || []).length]),
      shapes: (d.lineShapes || {})['H1006-23898'] || null,
      firstPts: ((d.shapes || {})[((d.lineShapes || {})['H1006-23898'] || [])[0]] || []).slice(0, 2) };
  });
  const stib5 = guard('stib 5', () => {
    const d = window.SOURCES.stib, l = d.lines['1'];
    return { nr: l[0], dest: (l[2] || []).map((x) => x[0]),
      shapes: (d.lineShapes || {})['1'] || null,
      seqLen: ((l[2] || [])[0] || [])[1] ? l[2][0][1].length : 0 };
  });

  /* 还原现场 */
  mode = prev.mode; $id('q').value = prev.q; UI_SRC = prev.ui;
  DATA = prev.data; SRC = prev.src; renderSrcTabs();
  guard('sugClose3', () => sugClose());
  await wait(60);
  return { stroke, strokeBad, labels, sugStops, dupRows, cands, boxes, geom, tec6, stib5, errors: errs };
})()
