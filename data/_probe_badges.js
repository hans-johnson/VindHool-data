(async () => {
  const out = {};
  for (const q of ['1', 'IC', 'S1', 'KT']) {
    UI_SRC = 'all'; mode = 'line'; document.getElementById('q').value = q;
    await run(false);
    const cards = [...document.querySelectorAll('#out .cand.line-cand')].slice(0, 12).map((b) => ({
      src: b.dataset.src, nr: b.querySelector('.cand-nr')?.textContent,
      bg: getComputedStyle(b.querySelector('.cand-nr')).backgroundColor,
    }));
    const colors = [...new Set(cards.map((x) => x.bg))];
    out[q] = { count: cards.length, colors, sample: cards.slice(0, 4) };
  }
  return out;
})()
