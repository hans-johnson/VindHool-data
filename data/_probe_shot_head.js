(async () => {
  UI_SRC = 'all'; renderSrcTabs();
  const l = (linesByNr('49') || [])[0];
  if (l) setDetailSource(l.src);
  setDrawer(2);
  drawerHeadLine({ lineId: l.lineId, nr: l.nr, dir: 0 });
  await new Promise((r) => setTimeout(r, 160));
  return { head: document.getElementById('drawer-toggle').textContent, src: SRC };
})()
