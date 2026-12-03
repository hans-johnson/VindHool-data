(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const d = document.getElementById('drawer');
  const st = Object.values(DATA.stops)[0];
  const latlng = L.latLng(+st[2], +st[3]);
  const before = d.dataset.h;

  map.fire('click', { latlng });
  await wait(350);
  const afterFirst = d.dataset.h;
  const selected = !!mapStopSel;

  map.fire('click', { latlng });
  await wait(350);
  const afterSecond = d.dataset.h;
  const kind = (typeof current !== 'undefined' && current && current.kind) || '';

  return {
    before, afterFirst, selected, afterSecond, kind,
    verdict: (before === '0' && afterFirst === '0' && selected && afterSecond === '1')
      ? 'PASS 地图点击不再弹底栏，二次点站仍可展开'
      : 'FAIL 检查各字段',
  };
})()
