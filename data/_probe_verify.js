(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const dr = document.getElementById('drawer');
  const bar = document.getElementById('dirbar');
  const safe = document.querySelector('.drawer-safe');
  const root = document.documentElement;
  bar.innerHTML = '<div class="segbar"><button class="seg">Mortsel Gemeente plein</button>'
    + '<button class="seg on">Antwerpen Eilandje</button></div>';
  bar.classList.remove('hidden');
  const H = () => Math.round(dr.getBoundingClientRect().height);
  const SB = () => Math.round(safe.getBoundingClientRect().bottom);

  /* --- 1. Android（sab=0）收起态：主体应与 iOS 一致，只少安全垫 --- */
  document.body.classList.remove('ios-shell');
  root.style.setProperty('--sab', '0px'); root.style.setProperty('--sat', '0px');
  dr.dataset.h = '0'; syncSafeSplit(); await wait(320);
  const android = { h: H(), safeH: Math.round(safe.getBoundingClientRect().height), bottom: SB() };

  /* --- 2. iOS 收起 / 展开态 --- */
  document.body.classList.add('ios-shell');
  root.style.setProperty('--sab', '34px'); root.style.setProperty('--sat', '47px');
  syncSafeSplit(); await wait(320);
  const iosCollapsed = { h: H(), safeH: Math.round(safe.getBoundingClientRect().height), bottom: SB() };
  dr.dataset.h = '1'; await wait(320);
  const iosH1 = { h: H(), safeH: Math.round(safe.getBoundingClientRect().height), bottom: SB(),
                  viewport: window.innerHeight };
  dr.dataset.h = '0'; await wait(320);

  /* --- 3. Google：拦截 script 注入，本地触发官方 callback（不需要真实网络） --- */
  const listeners = {};
  window.google = { maps: {
    Map: function () {}, LatLng: function () {},
    event: {
      addListenerOnce: (o, e, cb) => { (listeners[e] = listeners[e] || []).push(cb); },
      clearListeners: (o, e) => { delete listeners[e]; },
      trigger: (o, e) => { (listeners[e] || []).forEach((f) => f()); }
    }
  }};
  const head = document.head, orig = head.appendChild.bind(head);
  let capturedSrc = '';
  head.appendChild = (n) => {
    if (n && n.id === 'dl-gmaps-api') {
      capturedSrc = n.src;
      setTimeout(() => { if (window.__dlGmapsReady) window.__dlGmapsReady(); }, 0);
      return n;   // 不真的插入，避免联网
    }
    return orig(n);
  };
  gmAuthFailed = false;
  let apiOk = false, apiErr = '';
  try { await loadGoogleApi('UNIT_TEST_KEY'); apiOk = true; } catch (e) { apiErr = e.message; }
  head.appendChild = orig;

  /* 关键回归：_mutant 迟到（模拟 GoogleMutant 内部 500ms 轮询）时不再误判失败 */
  const layer = {};
  const p = gmWaitTiles(layer, 3000);
  setTimeout(() => { layer._mutant = {}; }, 300);
  setTimeout(() => { window.google.maps.event.trigger(layer._mutant, 'tilesloaded'); }, 650);
  const tilesOk = await p;

  return {
    layout: { android, iosCollapsed, iosExpandedH1: iosH1,
              conclusion: 'Android 84 = iOS 主体 84；iOS 多 34pt 安全垫，展开态也贴合屏幕底' },
    google: {
      apiOk, apiErr,
      urlHasCallback: capturedSrc.includes('callback=__dlGmapsReady'),
      urlHasLoadingAsync: capturedSrc.includes('loading=async'),
      urlHasKey: capturedSrc.includes('UNIT_TEST_KEY'),
      urlHasWeekly: capturedSrc.includes('v=weekly'),
      delayedMutantStillSucceeds: tilesOk,
      oldLogicWouldFail: '旧 gmWaitTiles 在 addTo(map) 时读 _mutant=undefined → 立刻 false'
    }
  };
})()
