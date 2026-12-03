'use strict';
/**
 * zone01.be 抓取底层：站点证书与域名不匹配（共享主机证书），需关闭校验；速率由调用方控制。
 * 只供 tools/zone01-fleet.js 与探针脚本使用。
 */
const https = require('https');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
/* 共享主机的 TLS 握手很慢，复用连接能把单请求从 ~4s 降到 ~1s；仍然只有一个 socket、串行发请求 */
const agent = new https.Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false });

function req(method, url, opts = {}) {
  const { timeout = 30000, referer = '', form = null } = opts;
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const body = form ? Buffer.from(form, 'utf8') : null;
    const r = https.request(u, {
      method,
      agent,
      rejectUnauthorized: false,
      headers: {
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'nl-BE,en;q=0.8',
        ...(referer ? { Referer: referer } : {}),
        ...(body ? { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': body.length } : {}),
      },
    }, (res) => {
      let buf = Buffer.alloc(0);
      res.on('data', (c) => { buf = Buffer.concat([buf, c]); });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: buf.toString('utf8') }));
    });
    r.on('error', reject);
    r.setTimeout(timeout, () => r.destroy(new Error('timeout ' + timeout + 'ms')));
    if (body) r.write(body);
    r.end();
  });
}

const get = (url, opts) => req('GET', url, opts);
const post = (url, form, opts) => req('POST', url, { ...opts, form });

module.exports = { get, post, UA };
