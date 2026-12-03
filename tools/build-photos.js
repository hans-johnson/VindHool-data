'use strict';
/**
 * 抓取 busphoto.eu 车辆页的缩略图 URL，回填 data/fleet.json 的 p 字段。
 *
 * - 车辆页在 Node https 下会偶发超时，改用 curl.exe 子进程
 * - 进度用追加日志 data/photo-log.ndjson（避免反复重写同一 JSON 触发 Windows EPERM）
 * - 支持断点续跑：日志里已有的车号会跳过
 *
 * 用法: node tools/build-photos.js [--limit 200] [--concurrency 12]
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const FLEET = path.join(ROOT, 'data', 'fleet.json');
const LOG = path.join(ROOT, 'data', 'photo-log.ndjson');
const CACHE = path.join(ROOT, 'data', 'photo-cache.json');
const args = process.argv.slice(2);
const limitArg = Number((args[args.indexOf('--limit') + 1] || 0)) || 0;
const concurrency = Number((args[args.indexOf('--concurrency') + 1] || 12)) || 12;

const RE = /https:\/\/s\d\.busphoto\.eu\/photo\/[0-9/]+\/[0-9]+_s\.jpg/;

function curl(url, timeout = 20) {
  return new Promise((resolve, reject) => {
    execFile('curl.exe', ['-s', '-L', '-m', String(timeout), '-A', 'Mozilla/5.0', '-w', '\n%{http_code}', url],
      { maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
        if (err) return reject(err);
        const i = stdout.lastIndexOf('\n');
        const code = stdout.slice(i + 1).trim();
        if (code !== '200') return reject(new Error('HTTP ' + code));
        resolve(stdout.slice(0, i));
      });
  });
}

let lastErr = '';
function append(line) {
  for (let i = 0; i < 6; i++) {
    try { fs.appendFileSync(LOG, line + '\n'); return true; } catch (e) { lastErr = e.code + ' ' + e.message; }
  }
  return false;
}

(async () => {
  const db = JSON.parse(fs.readFileSync(FLEET, 'utf8'));
  const old = fs.existsSync(LOG) ? (() => {
    const m = {};
    for (const line of fs.readFileSync(LOG, 'utf8').split('\n')) {
      const [no, photo] = line.split('\t');
      if (no && m[no] === undefined) m[no] = photo || '';
    }
    return m;
  })() : (fs.existsSync(CACHE) ? JSON.parse(fs.readFileSync(CACHE, 'utf8')) : {});
  const all = Object.keys(db.vehicles);
  let todo = all.filter((no) => db.vehicles[no][0].url && old[no] === undefined);
  if (limitArg) todo = todo.slice(0, limitArg);
  console.log(`待抓 ${todo.length} / 共 ${all.length} 辆（日志已有 ${Object.keys(old).length}），并发 ${concurrency}`);

  let done = 0, got = 0, writeFail = 0;
  let idx = 0;
  const t0 = Date.now();
  const worker = async () => {
    while (idx < todo.length) {
      const no = todo[idx++];
      const url = db.vehicles[no][0].url.split('#')[0];
      let photo = '';
      try {
        const m = (await curl(url)).match(RE);
        photo = m ? m[0] : '';
        if (photo) got++;
      } catch { /* 无照片或失败，都记空 */ }
      if (!append(no + '\t' + photo)) writeFail++;
      done++;
      if (done % 200 === 0) console.log(`  ${done}/${todo.length} 命中 ${got} 写入失败 ${writeFail} ${((Date.now() - t0) / 1000).toFixed(0)}s ${lastErr}`);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));

  // 汇总日志 → photo-cache.json
  const cache = {};
  for (const line of fs.readFileSync(LOG, 'utf8').split('\n')) {
    const [no, photo] = line.split('\t');
    if (no) cache[no] = photo || '';
  }
  for (let i = 0; i < 10; i++) { try { fs.writeFileSync(CACHE, JSON.stringify(cache)); break; } catch { /* 重试 */ } }

  let filled = 0;
  for (const no of all) {
    const v = db.vehicles[no][0];
    if (!v.p && cache[no]) { v.p = cache[no]; filled++; }
  }
  db.photoBuiltAt = new Date().toISOString();
  const out = JSON.stringify(db);
  for (let i = 0; i < 10; i++) { try { fs.writeFileSync(FLEET, out); break; } catch { /* 重试 */ } }
  console.log(`完成：本轮 ${done}，命中 ${got}，日志共 ${Object.keys(cache).length}，回填 ${filled}，用时 ${((Date.now() - t0) / 1000).toFixed(0)}s`);
})();
