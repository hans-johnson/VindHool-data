(async () => {
  UI_SRC = 'all'; renderSrcTabs();
  if (typeof openSheet === 'function') openSheet('search');   // 联想面板挂在搜索浮层里
  const q = document.getElementById('q');
  mode = 'line';
  q.value = '49';
  q.focus();
  sugRender();
  await new Promise((r) => setTimeout(r, 200));
  return { rows: [...document.querySelectorAll('#sug .sug-row')].slice(0, 6)
    .map((r) => r.textContent.replace(/\s+/g, ' ').trim().slice(0, 70)) };
})()
