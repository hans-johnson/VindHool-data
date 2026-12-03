'use strict';
/**
 * 手机尺寸开发预览：静态服务 + 文件变动自动刷新 + Chrome 手机模拟。
 * 只读取 index.html，不修改任何源文件（刷新脚本是服务端注入到响应里的）。
 *
 * 用法:
 *   node tools/dev-preview.js                # 起服务(8010) + 打开 Chrome 手机模拟(390×844 @3x)
 *   node tools/dev-preview.js --no-chrome    # 只起服务，给真机用（配合 tools/phone-connect.ps1）
 *   node tools/dev-preview.js --port 8011 --width 360 --height 800 --dpr 2
 *   node tools/dev-preview.js --no-shot      # 不截图自检
 *   node tools/dev-preview.js --open-path /web/index.html
 *
 * 停掉: 在终端按 Ctrl+C（会一并关闭它启动的 Chrome）。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '..');
const args = process.argv.slice(2);

function opt(name, def) {
  const i = args.indexOf('--' + name);
  if (i < 0) return def;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

const PORT = Number(opt('port', 8010));
const HOST = '127.0.0.1';
const WIDTH = Number(opt('width', 390));
const HEIGHT = Number(opt('height', 844));
const DPR = Number(opt('dpr', 3));
const USE_CHROME = !args.includes('--no-chrome');
const SHOT = !args.includes('--no-shot');
const PAGE = String(opt('open-path', '/index.html'));
const CDP_PORT = Number(opt('cdp-port', 9222));
const SHOT_DIR = String(opt('shot-dir', path.join(os.tmpdir(), 'delijn-devpreview', 'shots')));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
};

// 注入到 HTML 末尾的自动刷新客户端（只在响应里加，不改文件）
const LIVERELOAD = `
<script>
(function () {
  if (window.__devReload) return;
  window.__devReload = true;
  var es = new EventSource('/__dev/sse');
  es.addEventListener('reload', function () { location.reload(); });
  es.onerror = function () { /* 服务停了就先安静等着 */ };
})();
</script>
`;

const clients = new Set();
let lastBroadcastAt = 0;

function broadcast(reason) {
  const now = Date.now();
  if (now - lastBroadcastAt < 800) return;   // 同一次保存只刷新一次
  lastBroadcastAt = now;
  const msg = 'event: reload\ndata: ' + JSON.stringify({ reason: reason, at: Date.now() }) + '\n\n';
  for (const res of clients) {
    try { res.write(msg); } catch (e) { clients.delete(res); }
  }
  console.log('[reload] ' + reason + ' -> ' + clients.size + ' 个页面');
}

function serveFile(req, res, urlPath) {
  const decoded = decodeURIComponent(urlPath.split('?')[0]);
  const rel = decoded === '/' ? '/index.html' : decoded;
  const abs = path.join(ROOT, rel);

  // 只允许访问仓库目录内文件
  if (!abs.startsWith(ROOT)) { res.writeHead(403); return res.end('forbidden'); }

  fs.stat(abs, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 ' + rel);
    }
    const ext = path.extname(abs).toLowerCase();
    const headers = {
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Cache-Control': 'no-store, no-cache, must-revalidate',
    };
    // HTML 会被注入刷新脚本，长度会变，不能沿用原文件大小
    if (ext !== '.html') headers['Content-Length'] = st.size;
    res.writeHead(200, headers);
    if (ext === '.html') {
      const html = fs.readFileSync(abs, 'utf8');
      const idx = html.toLowerCase().lastIndexOf('</body>');
      const out = idx >= 0
        ? html.slice(0, idx) + LIVERELOAD + html.slice(idx)
        : html + LIVERELOAD;
      res.end(out);
    } else {
      fs.createReadStream(abs).pipe(res);
    }
  });
}

const server = http.createServer((req, res) => {
  const url = req.url || '/';

  if (url === '/__dev/sse') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write('event: hello\ndata: {}\n\n');
    clients.add(res);
    const ka = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 25000);
    req.on('close', () => { clearInterval(ka); clients.delete(res); });
    return;
  }

  if (url === '/__dev/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, clients: clients.size, port: PORT }));
  }

  serveFile(req, res, url);
});

// ---- 监听 index.html 变化：fs.watch + 轮询兜底 ----
let lastMtime = 0;
try { lastMtime = fs.statSync(path.join(ROOT, 'index.html')).mtimeMs; } catch (e) {}

function onChange(source) {
  console.log('[change] index.html 变了 (' + source + ')');
  broadcast('index.html');
}

try {
  let timer = null;
  fs.watch(path.join(ROOT, 'index.html'), { persistent: true }, () => {
    clearTimeout(timer);
    timer = setTimeout(() => onChange('fs.watch'), 250);
  });
} catch (e) {
  console.warn('[warn] fs.watch 不可用，改用轮询:', e.message);
}

setInterval(() => {
  fs.stat(path.join(ROOT, 'index.html'), (err, st) => {
    if (err) return;
    if (st.mtimeMs !== lastMtime) { lastMtime = st.mtimeMs; onChange('poll'); }
  });
}, 1000);

// ---- Chrome 手机模拟（CDP） ----
function findChrome() {
  const candidates = [
    path.join(process.env.ProgramFiles || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft/Edge/Application/msedge.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

async function cdpTargets() {
  const r = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/list');
  return r.json();
}

async function waitForCDP() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch('http://127.0.0.1:' + CDP_PORT + '/json/version');
      if (r.ok) return true;
    } catch (e) {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

function shotPath() {
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const t = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const name = 'shot-' + t.getFullYear() + pad(t.getMonth() + 1) + pad(t.getDate()) +
    '-' + pad(t.getHours()) + pad(t.getMinutes()) + pad(t.getSeconds()) + '.png';
  return path.join(SHOT_DIR, name);
}

let chromeProc = null;

async function startChrome() {
  const exe = findChrome();
  if (!exe) {
    console.warn('[warn] 没找到 Chrome/Edge，跳过手机模拟。可加 --no-chrome 或手动开浏览器。');
    return;
  }

  const profile = path.join(os.tmpdir(), 'delijn-devpreview', 'chrome-profile');
  fs.mkdirSync(profile, { recursive: true });

  // 窗口略大于模拟视口，留出一点边距便于观察
  const winW = Math.round(WIDTH) + 40;
  const winH = Math.round(HEIGHT) + 70;

  chromeProc = spawn(exe, [
    '--user-data-dir=' + profile,
    '--remote-debugging-port=' + CDP_PORT,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--window-size=' + winW + ',' + winH,
    'http://' + HOST + ':' + PORT + PAGE,
  ], { detached: false, stdio: 'ignore' });

  chromeProc.on('exit', () => { chromeProc = null; });

  if (!(await waitForCDP())) {
    console.warn('[warn] Chrome 调试端口没起来，手机模拟未生效（页面仍可看，只是不是手机尺寸）。');
    return;
  }

  const targets = await cdpTargets();
  const page = targets.find((t) => t.type === 'page' && String(t.url).includes(HOST + ':' + PORT)) ||
    targets.find((t) => t.type === 'page');
  if (!page) { console.warn('[warn] 没找到页面 target'); return; }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();

  ws.addEventListener('message', async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
      return;
    }
    if (msg.method === 'Page.frameStoppedLoading' || msg.method === 'Page.loadEventFired') {
      applyEmulation().catch(() => {});
      if (SHOT) setTimeout(() => takeShot(), 400);
    }
  });

  function send(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }

  async function applyEmulation() {
    await send('Emulation.setDeviceMetricsOverride', {
      width: WIDTH,
      height: HEIGHT,
      deviceScaleFactor: DPR,
      mobile: true,
      screenWidth: WIDTH,
      screenHeight: HEIGHT,
      screenOrientation: { type: 'portraitPrimary', angle: 0 },
    });
    await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  }

  let lastShotAt = 0;
  async function takeShot() {
    const now = Date.now();
    if (now - lastShotAt < 1500) return;   // 一次加载只留一张，避免重复图
    lastShotAt = now;
    try {
      const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      const file = shotPath();
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      console.log('[shot] ' + file);
    } catch (e) {
      console.warn('[warn] 截图失败:', e.message);
    }
  }

  ws.addEventListener('open', async () => {
    await send('Page.enable');
    await applyEmulation();
    // 首屏加载完再确认一次并截图
    setTimeout(() => { applyEmulation().catch(() => {}); if (SHOT) takeShot(); }, 1500);
    console.log('[chrome] 手机模拟已生效 ' + WIDTH + '×' + HEIGHT + ' @' + DPR + 'x');
  });

  ws.addEventListener('close', () => { console.log('[chrome] 调试连接断开（Chrome 可能被关掉了）'); });
}

server.listen(PORT, HOST, async () => {
  console.log('');
  console.log('  预览服务已启动: http://' + HOST + ':' + PORT + PAGE);
  console.log('  改完 index.html 保存即自动刷新（不用手动点刷新）');
  if (SHOT) console.log('  自检截图目录: ' + SHOT_DIR);
  console.log('  停止: Ctrl+C');
  console.log('');
  if (USE_CHROME) await startChrome();
  else console.log('  --no-chrome：给真机用，先跑 tools/phone-connect.ps1');
});

function shutdown() {
  console.log('\n[stop] 关闭...');
  try { server.close(); } catch (e) {}
  for (const res of clients) { try { res.end(); } catch (e) {} }
  if (chromeProc) { try { chromeProc.kill(); } catch (e) {} }
  setTimeout(() => process.exit(0), 300);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
