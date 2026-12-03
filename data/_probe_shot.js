(async () => {
  const q = document.getElementById('q');
  q.value = '1';
  mode = 'line';
  setDrawer(2);
  await run(false);
  await new Promise((r) => setTimeout(r, 250));
  const rows = [...document.querySelectorAll('#out .cand')].slice(0, 6)
    .map((b) => ({ text: b.textContent.replace(/\s+/g, ' ').trim().slice(0, 70), src: b.dataset.src }));
  return { count: document.querySelectorAll('#out .cand').length, first: rows, tab: document.querySelector('.srctab.on')?.textContent };
})()
