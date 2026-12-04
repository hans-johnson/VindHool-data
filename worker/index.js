// VindHool 网页入口：Basic Auth + 从 GitHub 取最新页面/PWA 静态资源
// Worker secrets：BASIC_USER、BASIC_PASS、APP_KEY（App 内嵌，用于跳过密码框）

const RAW_BASE = 'https://raw.githubusercontent.com/hans-johnson/VindHool-data/main/www/';
const REALM = 'VindHool';

const HTML = { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'public, max-age=600' };
const STATIC = {
  '/manifest.webmanifest': { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8', cache: 'public, max-age=600' },
  '/sw.js': { file: 'sw.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache', sw: true },
  '/icon-192.png': { file: 'icon-192.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/icon-512.png': { file: 'icon-512.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/icon-maskable-512.png': { file: 'icon-maskable-512.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/apple-touch-icon.png': { file: 'apple-touch-icon.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/favicon.png': { file: 'favicon.png', type: 'image/png', cache: 'public, max-age=86400' },
  '/favicon.ico': { file: 'favicon.png', type: 'image/png', cache: 'public, max-age=86400' },
};

function unauthorized() {
  return new Response('Authentication required', {
    status: 401,
    headers: { 'WWW-Authenticate': `Basic realm="${REALM}", charset="UTF-8"` },
  });
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let out = 0;
  for (let i = 0; i < a.length; i += 1) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return out === 0;
}

function isAuthorized(request, env) {
  const key = new URL(request.url).searchParams.get('k');
  if (key && env.APP_KEY && safeEqual(key, env.APP_KEY)) return true;
  if (!env.BASIC_USER || !env.BASIC_PASS) return false;
  const expected = `Basic ${btoa(`${env.BASIC_USER}:${env.BASIC_PASS}`)}`;
  return safeEqual(request.headers.get('Authorization') || '', expected);
}

async function upstream(file, cacheTtl) {
  return fetch(RAW_BASE + file, {
    headers: { 'User-Agent': 'vinhool-worker' },
    cf: { cacheEverything: true, cacheTtl },
  });
}

async function serve(request, meta) {
  try {
    const res = await upstream(meta.file, meta.sw ? 60 : 600);
    if (!res.ok) {
      return new Response(`上游取文件失败：HTTP ${res.status}`, { status: 502 });
    }
    const headers = new Headers();
    headers.set('Content-Type', meta.type);
    headers.set('Cache-Control', meta.cache);
    headers.set('X-Content-Type-Options', 'nosniff');
    if (meta.sw) headers.set('Service-Worker-Allowed', '/');
    const body = request.method === 'HEAD' ? null : res.body;
    return new Response(body, { status: 200, headers });
  } catch (e) {
    return new Response(`worker error: ${e && e.message ? e.message : String(e)}`, { status: 500 });
  }
}

export default {
  async fetch(request, env) {
    if (!isAuthorized(request, env)) return unauthorized();
    const path = new URL(request.url).pathname;
    if (path === '/' || path === '/index.html') return serve(request, HTML);
    const meta = STATIC[path];
    if (meta) return serve(request, meta);
    return new Response('Not found', {
      status: 404,
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow' },
    });
  },
};
