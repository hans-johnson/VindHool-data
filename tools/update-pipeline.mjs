#!/usr/bin/env node
/**
 * update-pipeline.mjs — De Lijn 实时「线路/车辆数据更新 + 重新打包 APK」一键流水线。
 *
 * 适用：以后 De Lijn 改了线路/走向/站点，或你补了车辆信息，跑这一条就能从源码重新构建
 *       单文件网页并打包成新的 debug APK。
 *
 * 用法（在 delijn-realtime 仓库根目录）：
 *   node tools/update-pipeline.mjs                       # 常规全量更新（不含可选步）
 *   node tools/update-pipeline.mjs --with-fotobus        # 同时把 data/fotobus-depots.txt 里的车场新车号合并进 zone01
 *   node tools/update-pipeline.mjs --with-photos         # 同时跑 busphoto/transphoto 抓取（重，补照片/车型，非必须）
 *   node tools/update-pipeline.mjs --only=index,backfill,web,apk   # 只跑指定步
 *   node tools/update-pipeline.mjs --continue            # 某步失败也继续
 *
 * 前置：
 *   - Node ≥ 18；delijn-realtime-android 与本项目是同级目录（sibling）。
 *   - 线路几何/类型需要 GTFS 缓存：把官方 GTFS 解压后的 stops.txt / routes.txt / shapes.txt
 *     放到 data/.gtfs-cache/ 下（见 SKILL.md 的「准备 GTFS 缓存」）。没有缓存时，
 *     build-line-modes / build-routes-min 会自动跳过并警告——线路号/站点仍能更新，只是
 *     车型(tram/bus)与地图折线不会刷新。
 *   - 打包 APK 需要本机有 Android SDK + Capacitor（已配好则直接出包）。
 *
 * 各步与数据链（仅供理解，脚本已按序编排）：
 *   线路/站点： build-index.js --force → backfill-stops.mjs → build-line-modes.mjs → build-routes-min.mjs
 *   车辆：      fleet-editable.xlsx → import-fleet.js → zone01-fleet.json
 *              （程序化补充）fotobus-scrape.mjs --merge → zone01-fleet.json
 *              （照片/车型增强，可选）build-fleet.js → fleet.json
 *   构建：      build-web.js （index.json + zone01-fleet.json 内联 → index.html）
 *   打包：      cap:sync → gradlew assembleDebug → app-debug.apk
 */
import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const ANDROID_REPO = path.resolve(ROOT, '..', 'delijn-realtime-android');
const GTFS_CACHE = path.join(ROOT, 'data', '.gtfs-cache');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const onlyArg = (argv.find((a) => a.startsWith('--only=')) || '').slice(7);
const ONLY = onlyArg ? onlyArg.split(',').map((s) => s.trim()).filter(Boolean) : null;
const withFotobus = has('--with-fotobus');
const withPhotos = has('--with-photos');
const cont = has('--continue');

const steps = [
  { id: 'index', name: '刷新线路/站点索引（来自 delijn.be 实时线路）', cmd: 'node tools/build-index.js --force', cwd: ROOT, optional: false },
  { id: 'backfill', name: '补全缺失站点（Haltes 全量；若有 GTFS stops.txt 则优先用坐标）', cmd: 'node data/backfill-stops.mjs', cwd: ROOT, optional: false },
  { id: 'modes', name: '写入线路类型 tram/bus（来自 GTFS routes.txt）', cmd: 'node data/build-line-modes.mjs', cwd: ROOT, optional: false, needsGtfs: 'gtfs-routes.txt' },
  { id: 'routes', name: '重建线路地图几何（来自 GTFS shapes.txt）', cmd: 'node data/build-routes-min.mjs', cwd: ROOT, optional: false, needsGtfs: 'shapes.txt' },
  { id: 'importFleet', name: '导入车辆表（fleet-editable.xlsx → zone01-fleet.json）', cmd: 'node tools/import-fleet.js', cwd: ROOT, optional: false },
  { id: 'fotobus', name: '合并 fotobus 新车号（data/fotobus-depots.txt）', cmd: 'node tools/fotobus-scrape.mjs --file data/fotobus-depots.txt --merge', cwd: ROOT, optional: true, enable: withFotobus },
  { id: 'buildFleet', name: '抓取照片/车型(busphoto/transphoto)→ fleet.json（重，可选）', cmd: 'node tools/build-fleet.js --no-photos', cwd: ROOT, optional: true, enable: withPhotos, heavy: true },
  { id: 'fixkt', name: '修复 Kusttram(KT) 站序：合并 3 条残缺记录为单线双方向', cmd: 'node tools/fix-kt.mjs', cwd: ROOT, optional: false },
  { id: 'web', name: '构建单文件 index.html', cmd: 'node tools/build-web.js', cwd: ROOT, optional: false },
  { id: 'capsync', name: '同步到 Android（cap sync）', cmd: 'npm run cap:sync', cwd: ANDROID_REPO, optional: false },
  { id: 'apk', name: '打包 APK（assembleDebug）', cmd: 'cd android && gradlew.bat assembleDebug --no-daemon', cwd: ANDROID_REPO, optional: false },
];

function gtfsReady(file) {
  return fs.existsSync(path.join(GTFS_CACHE, file));
}
function run(step) {
  const tag = `[${step.id}]`;
  console.log(`\n${'='.repeat(70)}\n${tag} ${step.name}\n  $ ${step.cmd}\n${'='.repeat(70)}`);
  try {
    execSync(step.cmd, { cwd: step.cwd, stdio: 'inherit', timeout: 600000 });
    console.log(`${tag} ✅ 完成`);
    return true;
  } catch (e) {
    console.error(`${tag} ❌ 失败（${e.message.split('\n')[0]}）`);
    if (!cont) process.exit(1);
    return false;
  }
}

console.log('De Lijn 实时 — 更新流水线');
console.log('仓库根: ' + ROOT);
console.log('Android 仓库: ' + ANDROID_REPO + (fs.existsSync(ANDROID_REPO) ? ' ✓' : ' ✗ 未找到'));
console.log('GTFS 缓存: ' + GTFS_CACHE + (fs.existsSync(GTFS_CACHE) ? ' ✓' : ' ✗ 缺失（几何/类型步将跳过）'));

let skipped = 0, ran = 0, failed = 0;
for (const step of steps) {
  if (ONLY && !ONLY.includes(step.id)) { console.log(`\n[${step.id}] 跳过（--only 未包含）`); continue; }
  if (step.needsGtfs && !gtfsReady(step.needsGtfs)) {
    console.log(`\n[${step.id}] ⚠️ 跳过：${step.needsGtfs} 不在 ${GTFS_CACHE}，几何/类型不会刷新（不影响线路号与站点）`);
    skipped++;
    continue;
  }
  if (step.optional && step.enable === false) {
    console.log(`\n[${step.id}] 跳过（可选步，未启用；用 --with-fotobus / --with-photos 开启）`);
    skipped++;
    continue;
  }
  ran++;
  const ok = run(step);
  if (!ok) failed++;
}

console.log(`\n${'='.repeat(70)}`);
console.log(`流水线结束：执行 ${ran} 步，跳过 ${skipped} 步${failed ? `，失败 ${failed} 步` : '，全部成功 ✅'}`);
if (fs.existsSync(path.join(ANDROID_REPO, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk'))) {
  const p = path.join(ANDROID_REPO, 'android', 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
  console.log('APK: ' + p);
  console.log('安装: adb install -r "' + p + '"');
}
console.log(`${'='.repeat(70)}`);
