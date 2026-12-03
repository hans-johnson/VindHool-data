#!/usr/bin/env node
/**
 * update.mjs — De Lijn 数据更新工具（菜单式，双击「更新数据.cmd」即可）
 *
 * 覆盖五件事：
 *   1 更新线路与站点   delijn 官网线路索引 + GTFS 站序/类型/折线 + Kusttram 修复
 *   2 更新车辆信息     zone01 车队库（扫缺口 / 增量补录 / 全量重抓 / 车型简称表）
 *   3/4/5 照片摄点     transphoto / busphoto / fotobus 三站各自独立，想更新哪站选哪站
 *   6 导入摄点成果     读外部成果目录（如 photo_heatmap_all）或本地采集结果，不联网
 *   7 构建 + 体检      生成 index.html 并跑 15 类断言
 *   8 发布打包         同步 www → 推送 → 云端出 APK/IPA → 拉到 dist/
 *
 * 免交互（以后接自动化用）：
 *   node tools/update.mjs routes
 *   node tools/update.mjs fleet:scan|fleet:add|fleet:full|fleet:model
 *   node tools/update.mjs photos:transphoto|photos:busphoto|photos:fotobus
 *   node tools/update.mjs photos:merge                 # 只聚合本地采集并合并
 *   node tools/update.mjs photos:import [成果目录]      # 导入外部成果（不联网）
 *   node tools/update.mjs build
 *   node tools/update.mjs publish
 *   node tools/update.mjs all
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ANDROID = path.resolve(ROOT, '..', 'delijn-realtime-android');
const GTFS_CACHE = path.join(ROOT, 'data', '.gtfs-cache');
const LOG_DIR = path.join(ROOT, 'data', 'logs');
const HEAT_DIR = path.join(ROOT, 'data', 'photo-heat');
/* 外部成果包只认主表 heatmap_locations*.csv；把必要的一份留在项目里，换机器也能复现 */
const IMPORT_HEAT_DIR = path.join(ROOT, 'data', 'photo-heat-import');
const EXTERNAL_HEAT_DIR = path.resolve(ROOT, '..', 'photo_heatmap_all');
const SKILL_SCRIPTS = path.join(os.homedir(), '.workbuddy-ai', 'skills', 'transphoto-photo-heatmap', 'scripts');
const PY = process.platform === 'win32' ? 'python' : 'python3';
const CI_REPO = 'hans-johnson/VindHool-iOS';
const FORCE = process.argv.includes('--force');

fs.mkdirSync(LOG_DIR, { recursive: true });
const LOG_FILE = path.join(LOG_DIR, `update-${tsCompact()}.log`);
const logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });

function tsCompact() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}
function out(s = '') {
  process.stdout.write(s + '\n');
  logStream.write(s + '\n');
}
function hr(title = '') {
  out('');
  out('─'.repeat(66));
  if (title) out(title);
  out('─'.repeat(66));
}

/* ---------------- 执行外部命令（流式，实时看进度） ---------------- */
function run(cmd, { cwd = ROOT, label = cmd, allowFail = false } = {}) {
  out(`$ ${cmd}`);
  const started = Date.now();
  return new Promise((resolve) => {
    const p = spawn(cmd, { cwd, shell: true, env: process.env });
    p.stdout.on('data', (d) => {
      process.stdout.write(d);
      logStream.write(d);
    });
    p.stderr.on('data', (d) => {
      process.stderr.write(d);
      logStream.write(d);
    });
    p.on('close', (code) => {
      const sec = ((Date.now() - started) / 1000).toFixed(0);
      if (code === 0) out(`✓ ${label}（${sec}s）`);
      else if (allowFail) out(`! ${label} 退出码 ${code}（${sec}s）—— 已忽略`);
      else out(`✗ ${label} 失败（退出码 ${code}，${sec}s）`);
      resolve(code === 0);
    });
  });
}

function hasFile(p) {
  return fs.existsSync(p);
}

/* ---------------- 1 线路 ---------------- */
async function taskRoutes() {
  hr('① 更新线路与站点');
  const gtfs = {
    routes: hasFile(path.join(GTFS_CACHE, 'gtfs-routes.txt')),
    shapes: hasFile(path.join(GTFS_CACHE, 'gtfs-shapes.txt')),
  };
  out(`GTFS 缓存：routes ${gtfs.routes ? '✓' : '✗'} · shapes ${gtfs.shapes ? '✓' : '✗'}`);
  if (!gtfs.routes || !gtfs.shapes) {
    out('提示：缺 GTFS 缓存时「线路类型」「地图折线」不会刷新，线路号与站点仍会更新。');
    out('      需要折线时单独跑：node data/build-routes-min.mjs --refresh（会重新下载 GTFS，较慢）');
  }
  const ok = [];
  ok.push(await run('node tools/build-index.js --force', { label: '抓取 delijn 官网站点索引' }));
  ok.push(await run('node data/backfill-stops.mjs', { label: '补全站点坐标/城市' }));
  if (gtfs.routes) ok.push(await run('node data/build-line-modes.mjs', { label: '写入线路类型 tram/bus' }));
  else out('· 跳过线路类型（无 routes.txt）');
  if (gtfs.shapes) ok.push(await run('node data/build-routes-min.mjs', { label: '重建线路折线' }));
  else out('· 跳过地图折线（无 shapes.txt）');
  ok.push(await run('node tools/fix-kt.mjs', { label: '修复 Kusttram 站序' }));
  return ok.every(Boolean);
}

/* ---------------- 2 车辆 ---------------- */
async function fleetScan() {
  hr('②-1 扫描缺口（只读）');
  const ok = await run('node tools/gap-scan.js', { label: '扫描 zone01 新增车' });
  const p = path.join(ROOT, 'data', '_gap-new.json');
  if (fs.existsSync(p)) {
    try {
      const gap = JSON.parse(fs.readFileSync(p, 'utf8'));
      const n = Array.isArray(gap) ? gap.length : (gap.nos || gap.list || []).length;
      out(`扫描结果：${n} 台待补录 → ${path.relative(ROOT, p)}`);
    } catch { /* 忽略格式差异 */ }
  }
  return ok;
}

async function fleetAdd() {
  hr('②-2 补录新车（扫描 → 抓取 → 合并）');
  if (!(await run('node tools/gap-scan.js', { label: '扫描缺口' }))) return false;
  const p = path.join(ROOT, 'data', '_gap-new.json');
  let n = 0;
  try {
    const gap = JSON.parse(fs.readFileSync(p, 'utf8'));
    n = Array.isArray(gap) ? gap.length : (gap.nos || gap.list || []).length;
  } catch { /* 忽略 */ }
  if (!n) { out('没有待补录的车，跳过抓取。'); return true; }
  out(`待补录 ${n} 台，按 1.6s/台 估算约 ${Math.ceil((n * 1.6) / 60)} 分钟。`);
  if (!(await run('node tools/fetch-add.js --in=data/_gap-new.json', { label: '补抓（走同一套四道闸门）' }))) return false;
  if (!(await run('node tools/merge-fleet-add.js --in=data/zone01-add.json', { label: '合并入库' }))) return false;
  return true;
}

async function fleetFull() {
  hr('②-3 全量重抓（慢，可能 2-3 小时）');
  out('全量会把 zone01 所有车号重新查一遍，只建议在怀疑数据大面积过期时用。');
  return run('node tools/zone01-fleet.js', { label: '全量抓取 zone01 车队' });
}

async function fleetModel() {
  hr('②-4 应用车型/简称优化表');
  const csv = path.join(ROOT, 'data', '_model-review.csv');
  if (!fs.existsSync(csv)) {
    out(`找不到 ${path.relative(ROOT, csv)}，先生成表：node tools/model-review.js`);
    return false;
  }
  return run('node tools/apply-model-review.js', { label: '从优化表生成覆盖规则' });
}

/* ---------------- 3 照片摄点 ---------------- */
const SITES = {
  transphoto: { host: 'transphoto.org', mode: 'points', delay: 10, maxReq: 52, tag: 'tp' },
  busphoto: { host: 'busphoto.eu', mode: 'points', delay: 3, maxReq: 60, tag: 'bp' },
  fotobus: { host: 'fotobus.msk.ru', mode: 'cells', delay: 3, maxReq: 40, tag: 'fp', zoom: 14, maxRep: 150 },
};

async function importHeat(dir) {
  hr('⑥ 导入摄点成果（不联网）');
  const hasImport = fs.existsSync(IMPORT_HEAT_DIR) &&
    fs.readdirSync(IMPORT_HEAT_DIR).some((f) => /^heatmap_locations.*\.csv$/i.test(f));
  const def = hasImport ? IMPORT_HEAT_DIR : (fs.existsSync(EXTERNAL_HEAT_DIR) ? EXTERNAL_HEAT_DIR : HEAT_DIR);
  let target = dir && String(dir).trim();
  if (!target && process.stdin.isTTY) {
    const a = (await ask(`成果目录（回车=${def}）：`)).trim();
    target = a || def;
  } else if (!target) {
    out(`非交互模式，使用默认成果目录：${def}`);
    target = def;
  }
  target = path.resolve(String(target).trim().replace(/^["']|["']$/g, ''));
  if (!fs.existsSync(target)) {
    out(`✗ 目录不存在：${target}`);
    return false;
  }
  const csv = fs.readdirSync(target).filter((f) => /^heatmap_locations.*\.csv$/i.test(f));
  if (!csv.length) {
    if (fs.existsSync(path.join(target, 'tiles'))) {
      out(`没有现成 CSV，按采集缓存聚合（${path.basename(target)}/tiles）`);
      const okAgg = await run(
        `"${PY}" "${path.join(SKILL_SCRIPTS, 'build_heatmap.py')}" --workdir "${target}"`,
        { label: '聚合为「位置 + 张数 + 代表图」' },
      );
      if (!okAgg) return false;
    } else {
      out('✗ 该目录里既没有 heatmap_locations*.csv，也没有采集缓存 tiles/');
      return false;
    }
  } else {
    out(`找到成果表：${csv.join(' · ')}`);
  }
  const ok = await run(`node tools/merge-heatmap.mjs --in="${target}"`, {
    label: '合并进 data/heatmap-locations.json',
  });
  if (!ok) return false;
  try {
    const rows = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'heatmap-locations.json'), 'utf8'));
    const bySite = {};
    for (const r of rows) bySite[r.site] = (bySite[r.site] || 0) + 1;
    out(`现有摄点：${rows.length} 个位置 / ${rows.reduce((s, r) => s + (+r.count || 0), 0)} 张`);
    out('分站：' + Object.entries(bySite).map(([k, v]) => `${k} ${v}`).join(' · '));
    out('下一步：选 7 构建页面（会把新摄点写进 index.html）');
  } catch { /* 统计失败不影响结果 */ }
  return true;
}

async function photoCollect(keys) {
  hr(`更新照片摄点（只跑 ${keys.join(' / ')}）`);
  if (!fs.existsSync(path.join(SKILL_SCRIPTS, 'collect.py'))) {
    out(`找不到采集脚本：${SKILL_SCRIPTS}`);
    out('（该技能在 ~/.workbuddy-ai/skills/transphoto-photo-heatmap/）');
    return false;
  }
  fs.mkdirSync(HEAT_DIR, { recursive: true });
  let allOk = true;
  for (const key of keys) {
    const s = SITES[key];
    if (!s) continue;
    const mins = Math.ceil((s.maxReq * s.delay) / 60) + (s.mode === 'cells' ? 4 : 0);
    out(`· ${s.host}：限速 ${s.delay}s × 最多 ${s.maxReq} 请求 ≈ ${mins} 分钟`);
    let cmd = `"${PY}" "${path.join(SKILL_SCRIPTS, 'collect.py')}" --workdir "${HEAT_DIR}" --host ${s.host} --mode ${s.mode} --tag ${s.tag} --delay ${s.delay} --max-req ${s.maxReq}`;
    if (s.mode === 'cells') cmd += ` --zoom ${s.zoom} --max-rep ${s.maxRep}`;
    allOk = (await run(cmd, { label: `${s.host} 采集` })) && allOk;
  }
  if (!allOk) {
    out('有站点采集失败（限速/网络），已采到的部分仍会聚合。');
  }
  return aggregateHeat();
}

async function aggregateHeat() {
  hr('聚合本地采集并合并（不联网）');
  if (!fs.existsSync(path.join(HEAT_DIR, 'tiles'))) {
    out(`没有采集缓存目录 ${path.relative(ROOT, HEAT_DIR)}/tiles，跳过。`);
    return false;
  }
  const ok = await run(
    `"${PY}" "${path.join(SKILL_SCRIPTS, 'build_heatmap.py')}" --workdir "${HEAT_DIR}"`,
    { label: '聚合为「位置 + 张数 + 代表图」' },
  );
  if (!ok) return false;
  return run('node tools/merge-heatmap.mjs --in=data/photo-heat', { label: '合并进 data/heatmap-locations.json' });
}

/* ---------------- 4 构建 + 体检 ---------------- */
async function taskBuild() {
  hr('⑦ 构建页面 + 体检');
  if (!(await run('node tools/build-web.js --dump-fleet', { label: '构建单文件 index.html' }))) return false;
  const ok = await run('node tools/verify-fleet.js', { label: '15 类断言体检' });
  if (!ok) out('⚠️ 体检未通过（ERROR > 0），建议先修数据再打包。');
  return ok;
}

/* ---------------- 5 发布打包 ---------------- */
function git(args, cwd = ANDROID) {
  return spawnSync('git', args, { cwd, encoding: 'utf8' });
}

function repoSlug() {
  const r = git(['remote', 'get-url', 'origin']);
  const url = (r.stdout || '').trim();
  const m = url.match(/github\.com[:/]([^/]+)\/([^/.]+)/i);
  return m ? `${m[1]}/${m[2]}` : CI_REPO;
}

function githubToken() {
  const p = spawnSync('git', ['credential', 'fill'], { input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8' });
  const m = (p.stdout || '').match(/password=(.*)/);
  return m ? m[1].trim() : null;
}

async function gh(pathname, token, opt = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`https://api.github.com/repos/${repoSlug()}${pathname}`, {
        ...opt,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'Content-Type': 'application/json',
          'User-Agent': 'vindhool-update-tool',
          ...(opt.headers || {}),
        },
      });
      const text = await r.text();
      if (!r.ok) {
        const err = new Error(`GitHub API ${r.status} ${pathname}: ${text.slice(0, 200)}`);
        err.status = r.status;
        throw err;
      }
      return text ? JSON.parse(text) : {};
    } catch (e) {
      lastErr = e;
      const retriable = !e.status || e.status >= 500 || e.status === 429;
      if (!retriable || attempt === 2) throw e;
      out(`  · 接口抖动（${e.message.slice(0, 60)}），2s 后重试…`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw lastErr;
}

async function pushViaApi(message) {
  const token = githubToken();
  if (!token) throw new Error('取不到 GitHub 凭据（git credential fill 返回空）');
  const head = await gh('/commits/main', token);
  const remoteSha = head.sha;
  const baseTree = head.commit.tree.sha;
  const file = path.join(ANDROID, 'www', 'index.html');
  const content = fs.readFileSync(file);
  out(`· API 推送：${(content.length / 1048576).toFixed(1)}MB → ${repoSlug()}`);
  const blob = await gh('/git/blobs', token, {
    method: 'POST',
    body: JSON.stringify({ content: content.toString('base64'), encoding: 'base64' }),
  });
  const tree = await gh('/git/trees', token, {
    method: 'POST',
    body: JSON.stringify({ base_tree: baseTree, tree: [{ path: 'www/index.html', mode: '100644', type: 'blob', sha: blob.sha }] }),
  });
  const now = new Date().toISOString();
  const person = { name: 'hans-johnson', email: '3396363+hans-johnson@users.noreply.github.com', date: now };
  const commit = await gh('/git/commits', token, {
    method: 'POST',
    body: JSON.stringify({ message, tree: tree.sha, parents: [remoteSha], author: person, committer: person }),
  });
  await gh('/git/refs/heads/main', token, {
    method: 'PATCH',
    body: JSON.stringify({ sha: commit.sha, force: false }),
  });
  return commit.sha;
}

async function waitCi(sha, timeoutMin = 45) {
  const token = githubToken();
  const deadline = Date.now() + timeoutMin * 60000;
  let last = '';
  while (Date.now() < deadline) {
    const runs = await gh('/actions/runs?per_page=10', token);
    const mine = (runs.workflow_runs || []).filter((r) => r.head_sha === sha);
    const line = mine.map((r) => `${r.name.replace(' (unsigned)', '')}:${r.status}${r.conclusion ? '/' + r.conclusion : ''}`).join('  ');
    if (line && line !== last) { out(`· CI ${line}`); last = line; }
    if (mine.length >= 2 && mine.every((r) => r.status === 'completed')) return mine;
    await new Promise((r) => setTimeout(r, 30000));
  }
  return null;
}

function unzip(zipPath, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const p = spawnSync(
    'powershell',
    ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destDir}' -Force`],
    { encoding: 'utf8' },
  );
  if (p.status !== 0) throw new Error(`解压失败：${p.stderr || p.stdout}`);
}

async function downloadArtifact(runId, token, nameHint, destFile) {
  const arts = await gh(`/actions/runs/${runId}/artifacts`, token);
  const list = arts.artifacts || [];
  const art = list.find((a) => nameHint.test(a.name)) || list[0];
  if (!art) return null;
  const zip = path.join(ROOT, 'data', '_tmp-artifact.zip');
  const url = `https://api.github.com/repos/${repoSlug()}/actions/artifacts/${art.id}/zip`;
  let ok = false;
  for (let attempt = 0; attempt < 3 && !ok; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2000 * attempt));
    // Windows 的 curl 用 schannel，证书吊销列表离线时会报 CRYPT_E_REVOCATION_OFFLINE，
    // 导致 artifact 下载三次全失败（API 调用走 Node fetch 不受影响）。加此参数绕过。
    const sslArgs = process.platform === 'win32' ? ['--ssl-no-revoke'] : [];
    const dl = spawnSync('curl', ['-sL', ...sslArgs, '--retry', '3', '--retry-delay', '2', '-H', `Authorization: Bearer ${token}`, '-o', zip, url]);
    ok = dl.status === 0 && fs.existsSync(zip) && fs.statSync(zip).size > 100000;
    if (!ok) out(`  · 产物下载失败（第 ${attempt + 1} 次），重试…`);
  }
  if (!ok) throw new Error(`下载构建产物失败：${art.name}`);
  const tmp = path.join(ROOT, 'data', '_tmp-artifact');
  fs.rmSync(tmp, { recursive: true, force: true });
  unzip(zip, tmp);
  const inner = fs.readdirSync(tmp).find((f) => /\.(apk|ipa)$/i.test(f));
  if (!inner) throw new Error('压缩包里没有 apk/ipa');
  fs.mkdirSync(path.dirname(destFile), { recursive: true });
  fs.copyFileSync(path.join(tmp, inner), destFile);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.rmSync(zip, { force: true });
  return { file: destFile, size: fs.statSync(destFile).size };
}

/* 同一天重复出包时不覆盖历史产物，自动加 -2 / -3 后缀 */
function uniquePath(p) {
  if (!fs.existsSync(p)) return p;
  const ext = path.extname(p), base = p.slice(0, -ext.length);
  let i = 2;
  while (fs.existsSync(`${base}-${i}${ext}`)) i++;
  return `${base}-${i}${ext}`;
}

async function remoteWwwSha(token) {
  try {
    const c = await gh('/contents/www/index.html?ref=main', token);
    return (c && c.sha) || null;
  } catch {
    return null;
  }
}

/* 从远程最近一组成功的构建里，把 APK / IPA 产物拉到 dist/。
   供「内容未变、不重复触发构建」时复用，避免点了发布却没有新包。
   注意：不能用本地 HEAD 的 sha 去匹配——git push 被 502 挡住时改用 API 提交，
   生成的远程 sha 与本地 git commit 的 sha 不同（内容相同）。这里按「最新一组成功
   的 Android+iOS 构建」取，因为它们就是当前线上内容的产物。 */
async function fetchBuiltArtifacts(_localSha, label = '已有构建') {
  const token = githubToken();
  if (!token) { out('· 读不到 GitHub 凭据，无法拉取产物'); return false; }
  let runs;
  let builtSha = '';
  try {
    const all = await gh('/actions/runs?per_page=15', token);
    const done = (all.workflow_runs || []).filter((r) => r.status === 'completed' && r.conclusion === 'success');
    // 取 remote 最近一次同时成功构建了两端（或至少一端）的 sha
    const bySha = new Map();
    for (const r of done) {
      if (!/Android|iOS/i.test(r.name)) continue;
      if (!bySha.has(r.head_sha)) bySha.set(r.head_sha, []);
      bySha.get(r.head_sha).push(r);
    }
    const pair = [...bySha.entries()].sort((a, b) =>
      (b[1][0].created_at || '').localeCompare(a[1][0].created_at || ''))[0];
    runs = pair ? pair[1] : [];
    if (pair) { builtSha = pair[0]; out(`· 采用远程构建 ${builtSha.slice(0, 7)}（${pair[1].length} 个 workflow）`); }
  } catch (e) {
    out('· 查询构建记录失败：' + e.message);
    return false;
  }
  const android = runs.find((r) => /Android/i.test(r.name) && r.conclusion === 'success');
  const ios = runs.find((r) => /iOS/i.test(r.name) && r.conclusion === 'success');
  if (!android && !ios) {
    out(`· ${label}没有成功的 APK/IPA 构建，需加 --force 重新触发`);
    return false;
  }
  const distDir = path.join(ANDROID, 'dist');
  const results = [];
  try {
    if (android) {
      const r = await downloadArtifact(android.id, token, /apk/i, uniquePath(path.join(distDir, `VindHool-${today()}.apk`)));
      if (r) results.push(['APK', r]);
    }
    if (ios) {
      const r = await downloadArtifact(ios.id, token, /ipa/i, uniquePath(path.join(distDir, `VindHool-unsigned-${today()}.ipa`)));
      if (r) results.push(['IPA', r]);
    }
  } catch (e) {
    out('✗ 下载产物失败：' + e.message);
  }
  if (!results.length) return false;
  out(`· 已从${label}（${builtSha.slice(0, 7)}）取回安装包：`);
  for (const [k, r] of results) out(`  ${k}: ${path.relative(ROOT, r.file)}  ${(r.size / 1048576).toFixed(1)}MB`);
  return true;
}

async function taskPublish() {
  hr('⑧ 发布打包（云端出 APK / IPA）');
  if (!fs.existsSync(ANDROID)) {
    out(`找不到 Android 仓库：${ANDROID}`);
    return false;
  }
  if (!hasFile(path.join(ROOT, 'index.html'))) {
    out('还没有 index.html，先跑 ⑦ 构建。');
    return false;
  }
  if (!(await run('node scripts/sync-www.mjs', { cwd: ANDROID, label: '同步网页到 www/' }))) return false;

  const token0 = githubToken();
  if (token0 && !FORCE) {
    const remoteSha = await remoteWwwSha(token0);
    const localSha = (spawnSync('git', ['hash-object', 'www/index.html'], { cwd: ANDROID, encoding: 'utf8' }).stdout || '').trim();
    if (remoteSha && localSha && remoteSha === localSha) {
      // 内容没变就不重复推送触发构建（省 15-25 分钟），但要把云端已构建好的包
      // 用当天日期取回到 dist/，否则用户会以为「点了发布却没生成 APK」。
      out('· 网页内容与线上完全一致，不重复触发构建，直接取回已有产物');
      const ok = await fetchBuiltArtifacts('', '云端已有构建');
      if (!ok) out('· 取回失败，可加 --force 强制重建后再试');
      return ok;
    }
  }

  const msg = `Data update ${today()}: routes / fleet / photo points`;
  const st = git(['status', '--porcelain', 'www/index.html']);
  let pushedSha = null;
  if ((st.stdout || '').trim()) {
    git(['add', 'www/index.html']);
    const c = git(['commit', '-m', msg]);
    if (c.status !== 0) { out('提交失败：' + (c.stderr || c.stdout || '').trim()); return false; }
    out('· 已本地提交');
  } else {
    out('· www/index.html 无变化（沿用上次提交）');
  }
  const head = git(['rev-parse', 'HEAD']);
  const localSha = (head.stdout || '').trim();

  out('· 推送到 GitHub…');
  const push = git(['push', 'origin', 'HEAD']);
  if (push.status === 0) {
    pushedSha = localSha;
    out('· git push 成功');
  } else {
    out('· git push 被拒/网络不通（常见是 github.com 隧道 502），改用 API 推送');
    try {
      pushedSha = await pushViaApi(msg);
      out(`· API 推送成功：${pushedSha.slice(0, 7)}`);
    } catch (e) {
      out('✗ 推送失败：' + e.message);
      return false;
    }
  }

  out('· 等云端构建（Android 约 3-5 分钟，iOS 约 10-20 分钟）…');
  const runs = await waitCi(pushedSha);
  if (!runs) { out('✗ 等待超时，可稍后到 Actions 页面查看。'); return false; }
  const android = runs.find((r) => /Android/i.test(r.name));
  const ios = runs.find((r) => /iOS/i.test(r.name));
  for (const r of runs) out(`  ${r.name}：${r.conclusion}`);
  if (android && android.conclusion !== 'success') out('⚠️ Android 构建失败，看 Actions 日志。');

  const token = githubToken();
  const distDir = path.join(ANDROID, 'dist');
  const results = [];
  try {
    if (android && android.conclusion === 'success') {
      const r = await downloadArtifact(android.id, token, /apk/i, uniquePath(path.join(distDir, `VindHool-${today()}.apk`)));
      if (r) results.push(['APK', r]);
    }
    if (ios && ios.conclusion === 'success') {
      const r = await downloadArtifact(ios.id, token, /ipa/i, uniquePath(path.join(distDir, `VindHool-unsigned-${today()}.ipa`)));
      if (r) results.push(['IPA', r]);
    }
  } catch (e) {
    out('✗ 下载产物失败：' + e.message);
  }
  if (!results.length) return false;
  out('');
  for (const [k, r] of results) {
    out(`  ${k}: ${r.file}  ${(r.size / 1048576).toFixed(1)}MB`);
  }
  return true;
}

/* ---------------- 菜单 ---------------- */
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
function ask(q) {
  return new Promise((res) => {
    /* 输入被管道喂完 / 界面关闭时，当作「0 退出」，不要抛 ERR_USE_AFTER_CLOSE */
    try { rl.question(q, (a) => res(a.trim())); }
    catch { res('0'); }
  });
}
function banner() {
  out('');
  out('╔══════════════════════════════════════════════════════════════╗');
  out('║   De Lijn 数据更新工具                                        ║');
  out('╚══════════════════════════════════════════════════════════════╝');
  out(`  仓库：${ROOT}`);
  out(`  Android：${ANDROID}${fs.existsSync(ANDROID) ? '' : '（未找到）'}`);
  out(`  日志：${path.relative(ROOT, LOG_FILE)}`);
}
function mainMenu() {
  out('');
  out('  1  更新线路与站点      官网线路索引 + GTFS 站序/类型/折线（5-20 分钟）');
  out('  2  更新车辆信息        zone01 车队库（扫缺口 / 补录 / 全量 / 车型表）');
  out('  3  照片摄点 transphoto  单站更新（限速 10s，约 10 分钟）');
  out('  4  照片摄点 busphoto    单站更新（约 4 分钟）');
  out('  5  照片摄点 fotobus     单站更新（约 5 分钟）');
  out('  6  导入摄点成果        外部成果目录 / 本地采集，只合并不联网');
  out('  7  构建页面 + 体检     生成 index.html，跑 15 类断言');
  out('  8  发布打包            同步 → 推送 → 云端 APK / IPA');
  out('  9  一键做全套          1 + 2(补录) + 7（不含摄点）');
  out('  0  退出');
}
async function fleetMenu() {
  out('');
  out('  1  扫缺口（只读，几十秒）');
  out('  2  补录新车（扫描 + 抓取 + 合并）     ← 日常用这个');
  out('  3  全量重抓（2-3 小时）');
  out('  4  应用车型/简称优化表（改过 _model-review.csv 后跑）');
  out('  0  返回');
}

async function fleetSub() {
  for (;;) {
    await fleetMenu();
    const a = await ask('选择：');
    if (a === '0' || a === '') return;
    if (a === '1') await fleetScan();
    else if (a === '2') await fleetAdd();
    else if (a === '3') await fleetFull();
    else if (a === '4') await fleetModel();
  }
}
/* 三站各跑各的，不再提供「三站都跑」——想更新哪站就在主菜单选哪一项 */
async function interactive() {
  banner();
  for (;;) {
    mainMenu();
    const a = await ask('\n选择（可多选，空格分隔，如 3 7）：');
    if (a === '0' || a === '') break;
    const picks = a.split(/[\s,]+/).filter(Boolean);
    for (const p of picks) {
      if (p === '1') await taskRoutes();
      else if (p === '2') await fleetSub();
      else if (p === '3') await photoCollect(['transphoto']);
      else if (p === '4') await photoCollect(['busphoto']);
      else if (p === '5') await photoCollect(['fotobus']);
      else if (p === '6') await importHeat();
      else if (p === '7') await taskBuild();
      else if (p === '8') await taskPublish();
      else if (p === '9') {
        await taskRoutes();
        await fleetAdd();
        await taskBuild();
      }
    }
    out('');
    out(`本次结束，日志：${path.relative(ROOT, LOG_FILE)}`);
  }
  rl.close();
  logStream.end();
}

/* ---------------- 命令行直跑 ---------------- */
async function cli(cmd) {
  banner();
  let ok = true;
  switch (cmd) {
    case 'routes': ok = await taskRoutes(); break;
    case 'fleet:scan': ok = await fleetScan(); break;
    case 'fleet:add': ok = await fleetAdd(); break;
    case 'fleet:full': ok = await fleetFull(); break;
    case 'fleet:model': ok = await fleetModel(); break;
    case 'photos:transphoto': ok = await photoCollect(['transphoto']); break;
    case 'photos:busphoto': ok = await photoCollect(['busphoto']); break;
    case 'photos:fotobus': ok = await photoCollect(['fotobus']); break;
    case 'photos:merge': ok = await aggregateHeat(); break;
    case 'photos:import': ok = await importHeat(process.argv[3] || ''); break;
    case 'build': ok = await taskBuild(); break;
    case 'publish': ok = await taskPublish(); break;
    case 'all':
      ok = (await taskRoutes()) && (await fleetAdd()) && (await taskBuild());
      break;
    default:
      out(`未知命令：${cmd}`);
      out('可用：routes | fleet:scan|add|full|model | photos:transphoto|busphoto|fotobus|merge|import <目录> | build | publish | all');
      ok = false;
  }
  out('');
  out(ok ? '✓ 完成' : '✗ 有步骤失败，看上面的 ✗ 行');
  logStream.end();
  process.exit(ok ? 0 : 1);
}

const cmd = process.argv[2];
if (cmd) cli(cmd);
else interactive();
