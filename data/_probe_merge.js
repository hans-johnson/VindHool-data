(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const errs = [];
  const guard = (tag, fn) => { try { return fn(); } catch (e) { errs.push(tag + ': ' + e.message); return null; } };

  /* 1. 默认就是「全部」：四家一起查，不再默认只查 De Lijn */
  const initial = {
    UISRC: UI_SRC, SRC,
    allTabOn: !!document.querySelector('.srctab[data-src="all"].on'),
    tabCount: document.querySelectorAll('.srctab').length,
    topLabel: document.getElementById('src-btn-lb').textContent,
    placeholder: document.getElementById('q').placeholder,
  };

  /* 2. 站点 / 线路查询跨源 */
  const st = guard('findStops', () => findStops('Gare du Midi', 12)) || [];
  const st2 = guard('findStops2', () => findStops('Midi', 12)) || [];
  const li = guard('linesByNr', () => linesByNr('1')) || [];
  const uniq = (a) => [...new Set(a.map((x) => x.src).filter(Boolean))].sort();

  /* 3. 联想也跨源（sugBuild 首次会建 4.2 万站索引，测一次耗时） */
  const t0 = performance.now();
  const sugS = guard('sugItems stop', () => sugItems('stop', 'Gare du Midi')) || [];
  const sugL = guard('sugItems line', () => sugItems('line', '1')) || [];
  const sugMs = Math.round(performance.now() - t0);

  /* 4. Google Maps 外链只带经纬度 */
  const url = guard('gmapPlaceUrl', () => gmapPlaceUrl(51.2194, 4.4025, 'Bruxelles-Midi (Gare du Midi)')) || '';
  const urlOk = url.includes('51.219400%2C4.402500') && !/%28|%29|Bruxelles|Gare/.test(url);
  const dirUrl = guard('gmapDirUrl', () => gmapDirUrl(51.2194, 4.4025)) || '';

  /* 5. 卫星档 = hybrid（带地名/道路标注） */
  const sat = { type: GOOGLE_OPTS.gsat.type, name: GOOGLE_OPTS.gsat.name, idKept: GOOGLE_OPTS.gsat.id };

  /* 6. 底图记忆：无 key 启动 / 自动兜底都不改写保存值 */
  const savedBefore = bmSavedId();
  localStorage.setItem('dl_basemap', 'google');
  const oldKey = gmKey; gmKey = '';
  guard('applySavedBasemap', () => applySavedBasemap());
  const afterNoKey = bmSavedId();
  localStorage.setItem('dl_basemap', 'gsat');
  guard('fallbackOsm', () => fallbackOsm('单元测试兜底'));
  const afterFallback = bmSavedId();
  gmKey = oldKey;
  const keepSaved = (afterNoKey === 'google' && afterFallback === 'gsat');
  localStorage.setItem('dl_basemap', savedBefore || 'osm');

  /* 7. Google 底图时 Leaflet 自带署名被隐藏（只剩 Google 原生一行） */
  const mapEl = document.getElementById('map');
  mapEl.classList.add('gm-active');
  const own = document.querySelector('#map .leaflet-control-attribution.dl-own');
  const ownHidden = own ? getComputedStyle(own).display === 'none' : null;
  mapEl.classList.remove('gm-active');

  /* 8. 候选列表标明运营商，且 data-src 带得住跨源 id */
  guard('renderCands', () => renderCands(st.slice(0, 4), 'Gare du Midi'));
  const cands = document.querySelectorAll('#out .cand[data-src]');
  const candSrcs = [...new Set([...cands].map((b) => b.dataset.src))].sort();

  /* 9. 线路搜索结果渲染：同号四家并列 */
  const oldMode = mode, oldQ = document.getElementById('q').value;
  mode = 'line'; document.getElementById('q').value = '1';
  guard('run line', () => run(false));
  const lineCands = document.querySelectorAll('#out .cand[data-src]');
  const lineSrcs = [...new Set([...lineCands].map((b) => b.dataset.src))].sort();
  const lineCandCount = lineCands.length;
  mode = oldMode; document.getElementById('q').value = oldQ;

  /* 10. 同名/近邻站跨源合并 + 站点卡里其它运营商的站台入口 */
  let cross = { ok: false };
  try {
    UI_SRC = 'all';
    const c = st2.find((x) => x.src === 'stib') || st.find((x) => x.src === 'stib') || st2[0] || st[0];
    if (c) {
      setDetailSource(c.src);
      const h = stopLinesHtml([c.id]);
      cross = { ok: h.includes('stp-xsrc'), htmlLen: h.length,
        entries: (h.match(/data-gostop=/g) || []).length,
        xsrcs: [...new Set([...h.matchAll(/data-gosrc="([^"]+)"/g)].map((m) => m[1]))].sort(),
        src: c.src, id: c.id, ownSrcAfter: SRC, uiSrcAfter: UI_SRC };
    }
  } catch (e) { cross.err = String(e.message); }

  /* 11. 切页签 与 跨源详情自动切实时源 */
  guard('switchSource tec', () => switchSource('tec'));
  const afterTec = { UISRC: UI_SRC, SRC, tab: document.querySelector('.srctab[data-src="tec"]').classList.contains('on') };
  guard('switchSource all', () => switchSource('all'));
  const afterAll = { UISRC: UI_SRC, SRC: SRC, allTab: document.querySelector('.srctab[data-src="all"]').classList.contains('on') };
  guard('setDetailSource sncb', () => setDetailSource('sncb'));
  const afterDetail = { UISRC: UI_SRC, SRC: SRC, allTabStillOn: document.querySelector('.srctab[data-src="all"]').classList.contains('on') };
  guard('switchSource delijn', () => switchSource('delijn'));
  guard('switchSource all2', () => switchSource('all'));

  await wait(120);
  return {
    initial,
    query: {
      stopSources: uniq(st), stopSources2: uniq(st2), stopCount: st.length,
      mergedGroups: st2.slice(0, 4).map((x) => ({ name: x.name, src: x.src, srcs: x.srcs })),
      lineSources: uniq(li), lineCount: li.length,
      sugStopSources: uniq(sugS), sugLineSources: uniq(sugL), sugBuildMs: sugMs,
      sugTotalAfter: sugTotal,
    },
    links: { url, urlOk, dirUrl },
    satellite: sat,
    basemap: { savedBefore, afterNoKey, afterFallback, keepSaved, gmapActiveRule: ownHidden },
    cands: { count: cands.length, srcs: candSrcs },
    lineCands: { count: lineCandCount, srcs: lineSrcs },
    crossLines: cross,
    switching: { afterTec, afterAll, afterDetail },
    errors: errs,
  };
})()
