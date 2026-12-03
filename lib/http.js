'use strict';
const https = require('https');
const http = require('http');
const zlib = require('zlib');

// 部分海外站点 IPv6 不可达，优先 IPv4，避免连接超时
require('dns').setDefaultResultOrder('ipv4first');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

/**
 * Minimal GET with gzip support + timeout. Returns { status, headers, body(Buffer), text }.
 */
function request(url, opts = {}) {
  const { timeout = 30000, headers = {}, redirects = 3 } = opts;
  return new Promise((resolve, reject) => {
    let settled = false;
    const u = new URL(url);
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.get(u, {
      headers: {
        'User-Agent': UA,
        'Accept': opts.accept || '*/*',
        'Accept-Encoding': 'gzip, deflate',
        ...headers,
      },
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        settled = true;
        request(next, { ...opts, redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      let stream = res;
      const enc = res.headers['content-encoding'];
      if (enc === 'gzip') stream = res.pipe(zlib.createGunzip());
      else if (enc === 'deflate') stream = res.pipe(zlib.createInflate());
      const chunks = [];
      stream.on('data', (c) => chunks.push(c));
      stream.on('error', reject);
      stream.on('end', () => {
        if (settled) return;
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('timeout ' + timeout + 'ms')));
  });
}

async function getText(url, opts = {}) {
  const r = await request(url, { accept: 'text/html,application/json,*/*', ...opts });
  return { ...r, text: r.body.toString('utf8') };
}

module.exports = { request, getText, UA };
