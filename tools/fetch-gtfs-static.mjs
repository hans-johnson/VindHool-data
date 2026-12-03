#!/usr/bin/env node
/**
 * 并行分段下载三家官方 GTFS 静态包（data.gtfs.be，支持 Accept-Ranges: bytes）。
 *
 * 为什么需要：本机到 data.gtfs.be 单连接只有 ~60 KB/s，79 MB 的 TEC 包串行要
 * 20 分钟以上，curl 还容易在 --max-time 到期时留下半截 zip。改成 8 路并行后
 * 实测可把总时长压到几分钟。下载完用 unzip -t 校验，半截包不会被误用。
 *
 * 用法：
 *   node tools/fetch-gtfs-static.mjs                # 全部三家
 *   node tools/fetch-gtfs-static.mjs --src=sncb    # 只下一家
 *   node tools/fetch-gtfs-static.mjs --parts=12    # 调整并发路数
 *
 * 输出目录：C:/Users/PHANT/Documents/Trae-CN/temp_20261105_02/gtfs/full/<src>.zip
 * 下游：tools/build-line-sequences.mjs（优先读这个目录里的完整包）
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { spawn, spawnSync } from 'child_process';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = 'C:/Users/PHANT/Documents/Trae-CN/temp_20261105_02/gtfs/full';
const argv = process.argv.slice(2);
const only = (argv.find((a) => a.startsWith('--src=')) || '').slice(6);
const PARTS = Number((argv.find((a) => a.startsWith('--parts=')) || '').slice(8)) || 8;
const FEEDS = {
  tec: 'https://data.gtfs.be/tec/gtfs/be-tec-gtfs.zip',
  stib: 'https://data.gtfs.be/stib/gtfs/be-stib-gtfs.zip',
  sncb: 'https://data.gtfs.be/sncb/gtfs/be-sncb-gtfs.zip',
};

function curl(args) {
  return new Promise((resolve) => {
    const p = spawn('curl', ['-sS', '-L', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    p.on('close', (code) => resolve({ code, out, err }));
  });
}
async function headSize(url) {
  const r = await curl(['-I', '--max-time', '30', url]);
  const m = /content-length:\s*(\d+)/i.exec(r.out);
  return m ? Number(m[1]) : 0;
}
async function fetchOne(src, url) {
  const size = await headSize(url);
  if (!size) throw new Error('拿不到 Content-Length');
  const tmp = path.join(os.tmpdir(), `gtfs-${src}-${process.pid}`);
  fs.mkdirSync(tmp, { recursive: true });
  const chunk = Math.ceil(size / PARTS);
  const ranges = [];
  for (let i = 0; i < PARTS; i += 1) {
    const s = i * chunk, e = Math.min(size - 1, s + chunk - 1);
    if (s > e) continue;
    ranges.push({ i, s, e, file: path.join(tmp, `p${String(i).padStart(2, '0')}`) });
  }
  const t0 = Date.now();
  const res = await Promise.all(ranges.map((r) =>
    curl(['-r', `${r.s}-${r.e}`, '--max-time', '900', '-o', r.file, url])));
  const bad = [];
  for (let k = 0; k < ranges.length; k += 1) {
    const r = ranges[k], want = r.e - r.s + 1;
    const got = fs.existsSync(r.file) ? fs.statSync(r.file).size : 0;
    if (res[k].code !== 0 || got !== want) bad.push(`#${r.i} code=${res[k].code} ${got}/${want} ${res[k].err.slice(0, 120)}`);
  }
  if (bad.length) throw new Error('分段失败：' + bad.join(' | '));
  const dest = path.join(OUT_DIR, `${src}.zip`);
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const fd = fs.openSync(dest, 'w');
  for (const r of ranges) {
    const buf = fs.readFileSync(r.file);
    fs.writeSync(fd, buf);
  }
  fs.closeSync(fd);
  for (const r of ranges) { try { fs.unlinkSync(r.file); } catch { /* ignore */ } }
  try { fs.rmdirSync(tmp); } catch { /* ignore */ }
  const sec = Math.round((Date.now() - t0) / 1000);
  const ok = spawnSync('unzip', ['-t', dest], { stdio: 'ignore' }).status === 0;
  console.log(`${src}: ${size} bytes · ${PARTS} 路并行 · ${sec}s · unzip -t ${ok ? 'OK' : '失败'} → ${dest}`);
  return ok;
}

for (const [src, url] of Object.entries(FEEDS)) {
  if (only && src !== only) continue;
  try { await fetchOne(src, url); }
  catch (e) { console.log(`${src}: 失败 —— ${e.message}`); }
}
