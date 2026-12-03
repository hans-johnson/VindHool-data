// VindHool 网页入口：Basic Auth + 从 GitHub 取最新 index.html（边缘缓存）
// 需要的 Worker secrets：BASIC_USER、BASIC_PASS、APP_KEY（App 内嵌，用于跳过密码框）

const RAW_URL = 'https://raw.githubusercontent.com/hans-johnson/VindHool-data/main/www/index.html';
const CACHE_KEY = 'https://vinhool-cache.internal/index.html';
const CACHE_TTL = 300;
const REALM = 'VindHool';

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
  const url = new URL(request.url);
  const key = url.searchParams.get('k');
  if (key && env.APP_KEY && safeEqual(key, env.APP_KEY)) return true;
  if (!env.BASIC_USER || !env.BASIC_PASS) return false;
  const expected = `Basic ${btoa(`${env.BASIC_USER}:${env.BASIC_PASS}`)}`;
  return safeEqual(request.headers.get('Authorization') || '', expected);
}

export default {
  async fetch(request, env, ctx) {
    if (!isAuthorized(request, env)) return unauthorized();

    const cache = caches.default;
    let cached = await cache.match(CACHE_KEY);
    if (!cached) {
      const upstream = await fetch(RAW_URL, {
        headers: { 'User-Agent': 'vinhool-worker' },
        cf: { cacheEverything: true, cacheTtl: CACHE_TTL },
      });
      if (!upstream.ok) {
        return new Response(`上游取页失败：HTTP ${upstream.status}`, { status: 502 });
      }
      cached = new Response(await upstream.text(), {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': `public, max-age=${CACHE_TTL}`,
        },
      });
      ctx.waitUntil(cache.put(CACHE_KEY, cached.clone()));
    }

    const headers = new Headers(cached.headers);
    headers.set('Cache-Control', 'no-store');
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(request.method === 'HEAD' ? null : cached.body, { status: 200, headers });
  },
};
