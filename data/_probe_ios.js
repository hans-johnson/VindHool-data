(async () => {
  const q = (s) => document.querySelector(s);
  const cs = (el) => getComputedStyle(el);
  /* 模拟 iPhone 全面屏：ios-shell + 34pt home indicator + 47pt 顶部 */
  document.body.classList.add('ios-shell', 'has-sab');
  document.documentElement.style.setProperty('--sab', '34px');
  document.documentElement.style.setProperty('--sat', '47px');
  const bar = document.getElementById('dirbar');
  bar.innerHTML = '<div class="segbar"><button class="seg" type="button">Mortsel Gemeente plein</button>'
    + '<button class="seg on" type="button">Antwerpen Eilandje</button></div>';
  bar.classList.remove('hidden');
  syncSafeSplit();
  /* drawer 有 height transition，等它落定再量 */
  await new Promise((r) => setTimeout(r, 450));
  const r = (el) => { const b = el.getBoundingClientRect(); return { h: Math.round(b.height), top: Math.round(b.top), bottom: Math.round(b.bottom) }; };
  const dr = q('#drawer'), safe = q('.drawer-safe');
  return {
    simulated: 'ios-shell / sab=34 / sat=47 / dirbar 右段选中',
    drawerH: dr.dataset.h,
    drawer: r(dr),
    drawerCssHeight: cs(dr).height,
    head: r(q('.drawer-head')),
    dirbar: r(bar),
    body: r(q('.drawer-body')),
    safePad: r(safe),
    safeBg: cs(safe).backgroundImage !== 'none' ? cs(safe).backgroundImage : cs(safe).backgroundColor,
    safeClass: safe.className,
    safePointer: cs(safe).pointerEvents,
    mapH: q('#map') ? Math.round(q('#map').getBoundingClientRect().height) : null,
    viewportH: window.innerHeight,
    topH: q('#top') ? Math.round(q('#top').getBoundingClientRect().height) : null,
    funcTypes: { loadGoogleApi: typeof loadGoogleApi, gmWaitTiles: typeof gmWaitTiles,
                 initSafeArea: typeof initSafeArea, syncSafeSplit: typeof syncSafeSplit },
    gmapsScript: (q('#dl-gmaps-api') || {}).src || '(未注入)'
  };
})()
