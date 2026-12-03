(async () => {
  UI_SRC = 'all'; renderSrcTabs();
  const q = document.getElementById('q');
  q.value = '49';
  mode = 'line';
  setDrawer(2);
  await run(false);
  syncDrawerHead();
  await new Promise((r) => setTimeout(r, 250));
  const rows = [...document.querySelectorAll('#out .cand.line-cand')].slice(0, 4)
    .map((b) => ({ text: b.textContent.replace(/\s+/g, ' ').trim().slice(0, 80), src: b.dataset.src }));
  return { count: document.querySelectorAll('#out .cand').length, first: rows,
    head: document.getElementById('drawer-toggle').textContent,
    statusbars: document.querySelectorAll('#out .statusbar').length };
})()
