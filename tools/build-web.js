'use strict';
/**
 * 把 data/index.json + data/fleet.json 内联进 web/app.html，产出可单独托管的
 * 单文件 index.html（无构建、无后端）。
 *
 * 用法: node tools/build-web.js [--out=路径] [--z01=路径]
 *   --out  输出 HTML 路径（默认 ROOT/index.html），供无侵入自测用
 *   --z01  zone01 车队库路径（默认 data/zone01-fleet.json）
 */
const fs = require('fs');
const path = require('path');
const { normModel } = require('./model-name.js');

const ROOT = path.join(__dirname, '..');
const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const prefix = `--${name}=`;
  const hit = argv.find((a) => a.startsWith(prefix));
  return hit ? path.resolve(ROOT, hit.slice(prefix.length)) : dflt;
};
const idx = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'index.json'), 'utf8'));
const fleet = fs.existsSync(path.join(ROOT, 'data', 'fleet.json'))
  ? JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'fleet.json'), 'utf8'))
  : { vehicles: {}, fetchedAt: '' };

/* 站点只内联「被站点序列引用」的子集：index.json 现有 19,089 条，其中 16,667 条被线路方向引用；
   页面运行时只按站 id 查名/查坐标（不需要未被引用的站），丢掉它们可省约 0.7 MB。
   字段收成 [名称, 城市, lat, lon]，zone/address 等页面不用的字段一律不内联。 */
const refStopIds = new Set();
for (const l of Object.values(idx.lines)) {
  for (const d of (l.dirs || [])) for (const sid of (d.stops || [])) refStopIds.add(String(sid));
}
const stops = {};
let stopsSkipped = 0;
for (const [id, s] of Object.entries(idx.stops)) {
  if (!s || !s.n) continue;
  if (!refStopIds.has(id)) { stopsSkipped++; continue; }
  stops[id] = [s.n, s.p || '', s.lat || 0, s.lon || 0];
}
const stopsRawBytes = Buffer.byteLength(JSON.stringify(idx.stops));
const stopsBytes = Buffer.byteLength(JSON.stringify(stops));
console.log(`站点：index ${Object.keys(idx.stops).length} 条 → 内联 ${Object.keys(stops).length} 条（省 ${stopsSkipped} 条），` +
  `${Math.round(stopsRawBytes / 1024)}KB → ${Math.round(stopsBytes / 1024)}KB`);
// [线路号, 方向终点, [[终点, [站点序列...], 方向码, 偏离站]], 类型]
// 方向码供页面 routeDir() 与 routes-min.json 的 d 对齐（同一 d 可有两个不同终点，必须 d + to 一起匹配）；
// 偏离站（index 侧已复核 >300 m）原样带上，供 seqListHtml 末尾单列「偏离轨迹（N）」；
// 类型 m = 'tram' | 'bus'（index 侧已按 GTFS route_type + 线路号核对过），是页面车辆类型判定的第一优先级。
// 其余消费方（doLine / seqUnion / 方向按钮）只读 [0]/[1]，不受新增下标影响。
/* De Lijn 官网个别方向标签是「A     > B」式的区间说明（如 Oostende 5 路 5059：
   "Oostende Elisabethlaan     > Stene Dorp"）。
   核对官方 GTFS 轨迹：该方向折线终点就在 51.21415,2.90787 = Oostende Elisabethlaan，
   而 Stene Dorp (501346, 51.20296,2.91415) 在南边 1.3 km、根本不在这一方向的站序里。
   所以 A 才是真实终点，"> B" 只是「开往 B 方向 / 下一段」的提示，不是站名也不是线路名；
   整串显示出来就会让人以为凭空多出一个叫 Stene Dorp 的终点。
   统一只留 > 前面的 A 并压掉多余空白；ROUTES 的 to 用同一函数归一，几何仍按 d+to 匹配。 */
function cleanDest(s) {
  const parts = String(s || '').replace(/\s+/g, ' ').trim().split(/\s*>\s*/);
  return parts[0].trim();
}
const lines = {};
for (const [lineId, l] of Object.entries(idx.lines)) {
  lines[lineId] = [
    l.nr,
    [...new Set(l.dirs.map((d) => cleanDest(d.dest)).filter(Boolean))].join('|'),
    l.dirs.map((d) => [cleanDest(d.dest), d.stops || [], d.code != null ? String(d.code) : '',
      Array.isArray(d.offRoute) && d.offRoute.length ? d.offRoute : null]),
    l.m === 'tram' || l.m === 'bus' ? l.m : '',
  ];
}
const models = fs.existsSync(path.join(ROOT, 'data', 'models.json'))
  ? JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'models.json'), 'utf8'))
  : {};
const modelIds = {};
const fleetCompact = {};
// 「公司 × 车型」清单页要用对的参数：车库页是 did=，城市聚合页是 cid=
const srcKind = {};
for (const s of fleet.sources || []) {
  const m = /list\.php\?(did|cid)=(\d+)/.exec(s.url || '');
  if (m) srcKind[`${s.site || ''}|${m[2]}`] = m[1];
}
/* zone01.be 全量抓取结果（data/zone01-fleet.json，5,634 条）：
   车型/底盘/车牌/车主/服役起止以 zone01 为唯一权威；有轨电车由 transphoto 补（src:"transphoto"），
   两者都没有的车号才回落到旧车队库（fleet.json）。数据已在抓取阶段定案，这里只做取值，不改写、不归一。 */
const z01File = argOf('z01', path.join(ROOT, 'data', 'zone01-fleet.json'));
const z01Raw = fs.existsSync(z01File) ? JSON.parse(fs.readFileSync(z01File, 'utf8')) : {};
/* 车型类型表要在类型判定之前加载（原来放在文件末尾，导致只能靠 site 猜电车）。 */
const modelModesFile = path.join(ROOT, 'data', 'model-modes.json');
const modelModes = fs.existsSync(modelModesFile) ? JSON.parse(fs.readFileSync(modelModesFile, 'utf8')) : {};
const modelModesLc = {};
for (const [k, v] of Object.entries(modelModes)) modelModesLc[String(k).trim().toLowerCase()] = v;

/* 电车条目不能吃 zone01 记录：同号可能撞到公交（如 2017 安特卫普 PCC / 鲁汶公交），
   把公交的车身挂到电车上会串号。电车只认 transphoto 或旧车队库。
   ⚠ 不能只看 site === 'transphoto'：transphoto 也收录了少量巴士（如 3105 BYD K9UD），
   那样会把巴士判成电车，进而丢掉 zone01/Excel 里用户改好的车型名（"BYD K9UD" →
   transphoto 抓来的 "BYD K9UD / B12E01"）。改为「车型表优先 → 车场名含 tram → 关键字」。 */
const isTramCandidate = (v) => {
  if (!v) return false;
  const nm = String(v.model || '').trim();
  const mk = modelModesLc[nm.toLowerCase()];
  if (mk === 'tram') return true;
  if (mk === 'bus') return false;
  if (/tram/i.test(String(v.depot || ''))) return true;
  return /(urbos|hermelijn|albatros|pcc|cgta|flexity|t2000|t3000|bombardier|siemens|motor car|tram)/i.test(nm);
};
/* 车辆详情（底盘/年份/状态）：busphoto / transphoto 车辆页抓取结果
   序列化到 fleet 数组第 [0..14] 位：
   [model, plate, url, photo, depot, city, did, kind, year, status, chassis, operator, from, to, abbr]
   后四位（operator/from/to/abbr）来自 zone01；页面只用 abbr（车型简称），
   model 始终保持全称，详情页展示全称。 */
const details = fs.existsSync(path.join(ROOT, 'data', 'details.json'))
  ? JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'details.json'), 'utf8'))
  : {};
/* 手工补录记录：import-fleet.js 给原本为 null 的车号补建的记录，字段集里没有 src、zhid 为空，
   但填了车型(body)/简称(abbr)。旧逻辑要求公交记录必须有 zhid，会把 Excel 里补的车型整条丢掉。
   判据收紧到「无 zhid + 无 src + 有 body」：不会误收 495 条 src=transphoto 的无 zhid 电车，
   因此原来公交/电车防串号的口径完全不变。 */
const isManualBus = (zr) => !!zr && !zr.zhid && !zr.src && !!String(zr.body || '').trim();
/* 有轨电车补录（transphoto 来源、无 zhid、有车型）：与 495 条无 zhid 电车记录同一批，
   原来为防公交/电车串号被整批排除，导致 7224 这类「库里有型号、app 显示未在册」。
   这里只在「该号不在 fleet.json（即不是公交）」时按电车进内联，方式=3，不碰任何公交记录。 */
const isTransphotoTram = (zr) => !!zr && zr.src === 'transphoto' && !!String(zr.body || '').trim();
/* zone01 里值为 null 的车号 = 没有权威记录，且 Excel 车型列也为空 → 按「没有车」处理。
   旧 busphoto 库里还挂着 133 台老旅游车/错号（如 921095 → Van Hool A12 LF E），
   以前会回落旧库凭空编出车型；现在整条不内联。Excel 补了车型后 z01Raw[no] 变成对象，
   由手工补录逻辑正常收录，不受这条规则影响。 */
const ghostNos = new Set(Object.entries(z01Raw).filter(([, r]) => r === null).map(([n]) => n));
/* ---------- 来源准入闸门 ----------
   这个 app 的车队库只服务于「能拿到车号的实时源」：
     De Lijn GTFS-RT 有车号/车牌；TEC VehiclePositions 有 V5406-3327 车队号 + 真实 GPS；
     STIB VehiclePositions 只有 pointId，没有车队号也没有经纬度（见 app.html 的 stibVehicles），
     即它的车永远无法和车辆档案对上号——这种来源的车进库只会污染车号索引，
     搜 De Lijn 车号时撞上布鲁塞尔的同号车，显示错车型。
   实测混进来 1638 条：busphoto 的 did=1903 是「Brussels」车型聚合页（depot 多为 STIB-MIVB），
   外加挂在这个页下的 Musée du tram（遗产车）与布鲁塞尔本地承包商。整页剔除，
   因为这些车号属布鲁塞尔号段，与 De Lijn / TEC 都不通用，且没有任何源能验证对应关系。 */
const BLOCKED_DID = new Set([1903]);
const BLOCKED_DEPOT = /(stib|mivb|mus[ée]e du tram|musee du tram)/i;
const isBlockedSource = (x) => !!x && (BLOCKED_DID.has(x.did) || (!x.did && BLOCKED_DEPOT.test(String(x.depot || ''))));
/* 体检隔离清单（data/_quarantine.json，由 tools/verify-fleet.js --write-quarantine 生成）：
   车牌不属于本号、对应遗产车、车主为空、属别家运营商等明确错误的车号，构建时整条跳过。
   不改源数据——想恢复某个号，从清单里删掉那一条即可。 */
let quarantineNos = new Set();
try {
  const q = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', '_quarantine.json'), 'utf8'));
  quarantineNos = new Set((q.items || []).map((x) => String(x.no)));
} catch (e) { /* 没有清单就是没有隔离，正常构建 */ }
let quarantined = 0;
let srcBlocked = 0;
let manualUsed = 0;
let tramUsed = 0;
let ghostSkipped = 0;
for (const [no, arr] of Object.entries(fleet.vehicles)) {
  if (ghostNos.has(no)) { ghostSkipped++; continue; }
  if (quarantineNos.has(String(no))) { quarantined++; continue; }
  /* 同号可能有多台（不同来源页各挂着这个号）。先滤掉不可用来源再看还剩没剩，
     并在剩下的里优先取 De Lijn 体系那条，避免 arr[0] 恰好是别家的车。 */
  const usable = arr.filter((x) => !isBlockedSource(x));
  if (!usable.length) { srcBlocked++; continue; }
  const v = usable[0] || {};
  const d = details[no] || {};
  const isTram = isTramCandidate(v);
  /* 类型码：电车 3；公交 1（busphoto 的 cid 聚合页用 2）。以前只要不是 busphoto 就写 3，
     导致 transphoto 收录的巴士（3105）带上电车码，页面兜底时会把巴士画成电车色。 */
  const k = isTram ? 3 : (v.site === 'busphoto' && srcKind[`busphoto|${v.did}`] === 'cid' ? 2 : 1);
  const zrRaw = z01Raw[no];
  /* 取值只认同类记录：公交吃 zone01 命中（有 zhid）或 Excel 手工补录，电车只吃 transphoto 补录，
     否则同号撞车时会把另一类车的车身/车牌挂过来 */
  const zr = zrRaw && (isTram ? zrRaw.src === 'transphoto' : (!!zrRaw.zhid || isManualBus(zrRaw))) ? zrRaw : null;
  if (zr && isManualBus(zrRaw)) manualUsed++;
  /* 状态归一一档代码：in = 在役（可运营）；ret = 明确退役/停驶/封存；
     其余（含「Location and status unknown」与空值）= ''，页面按「在册未上线」（NIS）显示类型色删除线，
     不能因为来源没写状态就当成退役（否则整片车号都会变红）。 */
  const stRaw = d.s || '';
  const st = stRaw
    ? (/in operation|in service|operational/i.test(stRaw) ? 'in'
      : /scrapped|out of service|abandoned|dead storage/i.test(stRaw) ? 'ret' : '')
    : '';
  /* 字段按记录级整体替换，不逐字段拼：命中 zone01（公交看 zhid、电车看 src=transphoto）就整条取
     zone01 的 车型/车牌/链接/底盘；完全没有记录才回落到旧车队库，避免半条 zone01 + 半条旧库串号。 */
  let model = zr ? (zr.body || '') : (v.model || '');
  const plate = zr ? (zr.plate || '') : (v.plate || '');  /* 车辆页链接按 zone01 → transphoto → busphoto/fotobus 排序：
     zone01 有记录的车直接把 [2] 指向 zone01 车辆页；电车/未命中沿用原来源链接。 */
  const url = zr ? (zr.url || '') : (v.url || '');
  let chassis = zr ? (zr.chassis || '') : (d.c || '');
  /* 回落到 transphoto 抓取值时，车型名是「车型 / 底盘」格式（BYD K9UD / B12E01）。
     车型名只留前半段，后半段进底盘字段——两个字段本就分开展示，不该在车型里重复。 */
  if (!zr && !chassis && model.includes(' / ')) {
    const parts = model.split(' / ');
    model = parts[0].trim();
    chassis = parts.slice(1).join(' / ').trim();
  }
  /* 回落到旧车队库时车型名是 busphoto 原值（如 "MAN A23 Lion's City G NG323"），
     同样按规范归一，否则同一车型会出现「MAN LC A23」和「MAN A23 Lion's City G NG323」两种写法、
     简称还是空的。normModel 只认 MAN Lion's City 与有轨电车，其他车型原样返回。 */
  let abbr = (zr && zr.abbr) || '';
  if (!zr && model) {
    const nm = normModel(model, chassis);
    if (nm) { model = nm.body; abbr = nm.abbr; }
  }
  fleetCompact[no] = [model, plate, url, v.p || '', v.depot || '', v.city || '', v.did || 0, k, d.y || '', st, chassis,
    (zr && zr.operator) || '', (zr && zr.from) || '', (zr && zr.to) || '', abbr];
  /* 车型总览链接仍按 busphoto 的车型 id：zone01 车型名没有 id 表，
     用同一辆车的旧车型名取 id 挂到 zone01 名上（只影响链接，不改正显示值） */
  if (model && models[model]) modelIds[model] = models[model];
  else if (zr && model && v.model && models[v.model]) modelIds[model] = models[v.model];
}

/* zone01 里有、旧车队库没有的车号（当前仅 331118）也要进内联：
   zone01 是权威源，不能因为旧库缺号就把这辆车从页面里漏掉。kind 按公交走 1。 */
for (const [no, zr] of Object.entries(z01Raw)) {
  /* 旧车队库里没有的车号也要进内联：原来只认 zhid，手工补录（无 zhid 无 src 有 body）同样要收。
     transphoto 电车（无 zhid、有车型）曾整批排除导致 7224 等「库里有型号却显示未在册」；
     现在按电车进内联（方式=3），但仅当该号不在 fleet.json（非公交）时，避免公交/电车串号。 */
  if (fleetCompact[no] || !zr || quarantineNos.has(String(no))) continue;
  if (zr.zhid || isManualBus(zr)) {
    if (isManualBus(zr)) manualUsed++;
    fleetCompact[no] = [zr.body || '', zr.plate || '', zr.url || '', '', '', '', 0, 1, '', '', zr.chassis || '',
      zr.operator || '', zr.from || '', zr.to || '', zr.abbr || ''];
    if (zr.body && models[zr.body]) modelIds[zr.body] = models[zr.body];
  } else if (isTransphotoTram(zr)) {
    tramUsed++;
    fleetCompact[no] = [zr.body || '', zr.plate || '', zr.url || '', '', '', '', 0, 3, '', '', zr.chassis || '',
      zr.operator || '', zr.from || '', zr.to || '', zr.abbr || ''];
    if (zr.body && models[zr.body]) modelIds[zr.body] = models[zr.body];
  }
}

/* zone01.be 车辆页：车号 → Hercules 详情 ID（zhid）。
   以 z01Raw 为准直接遍历：zhid 非空且不是电车候选即收录（不比对旧库车牌，旧库可能写错/缺号，
   如 2886 旧库车牌与 zone01 不一致、331118 旧库根本没有）；2017 这类电车 zhid 为空自然被排除。
   页面运行时拼 https://www.zone01.be/hercules/bus/<zhid>，所以只内联 6–8 字节的 ID。 */
const z01 = {};
/* 手工补录记录没有 zhid（没有可拼的 Hercules 车辆页），不进这张映射；
   页面车辆详情用的是 fleet[no][2] 的 url 字段，为空就不显示链接，不会拼出 undefined URL。 */
for (const [no, zr] of Object.entries(z01Raw)) {
  if (!zr || !zr.zhid) continue;
  if (isTramCandidate({ site: zr.site, model: zr.body })) continue;
  z01[no] = zr.zhid;
}

/* 有轨电车车型目录：busphoto/transphoto 的 De Lijn 车库清单里没有 tram 车辆
   → 只能收录车型名（不做号段推断），界面按「名称目录」标注 */
const tramModels = ['Hermelijn', 'Albatros', 'PCC', 'Urbos'];

/* 类型表（数据侧产出）：data/line-modes.json 线路 → tram/bus（361 条）、
   data/model-modes.json 车型全名 → tram/bus（266 条），共约 13 KB，直接内联。
   页面「线路 m → 车型库 → 关键字 → 同线路多数 → 中性」的判定只读这两张表，不各自实现。 */
const lineModesFile = path.join(ROOT, 'data', 'line-modes.json');
const lineModes = fs.existsSync(lineModesFile) ? JSON.parse(fs.readFileSync(lineModesFile, 'utf8')) : {};

/* 车辆照片挑选结果（data/veh-photos.json，构建期按拍摄日期在 busphoto / transphoto 之间取最新）
   车号 → [缩略图直链, 拍摄日期, 照片页, 站点]；没有条目的车号 = 两边都没有照片（卡片显示「暂无」） */
const vehPhotosFile = path.join(ROOT, 'data', 'veh-photos.json');
const vehPhotos = fs.existsSync(vehPhotosFile)
  ? (JSON.parse(fs.readFileSync(vehPhotosFile, 'utf8')).v || {})
  : {};
/* 无权威记录的车号按「没有车」处理，照片索引里的残留也一并剔除，
   否则实时 feed 撞上这些号时详情页仍会冒出「显示照片」按钮 */
const vehPhotosClean = Object.fromEntries(Object.entries(vehPhotos).filter(([no]) => !ghostNos.has(no)));
/* 中文地名索引（构建期内联，运行时零请求）：
   zh-geo.json = 1194 条地名（city 590 / station 604）；city-zh.json = 城市值 → 中文名。 */
const zhGeoFile = path.join(ROOT, 'data', 'zh-geo.json');
const zhGeo = fs.existsSync(zhGeoFile) ? JSON.parse(fs.readFileSync(zhGeoFile, 'utf8')) : null;
const cityZhFile = path.join(ROOT, 'data', 'city-zh.json');
const cityZh = fs.existsSync(cityZhFile) ? JSON.parse(fs.readFileSync(cityZhFile, 'utf8')) : null;
/* 有轨电车建造年份（zone01 只覆盖巴士，电车靠 transphoto 车辆页抓「Построен」）。
   data/tram-years.json = { 车号: "2001" }，由 tools/fetch-tram-years.mjs 生成。 */
const tramYearsFile = path.join(ROOT, 'data', 'tram-years.json');
const tramYears = fs.existsSync(tramYearsFile) ? JSON.parse(fs.readFileSync(tramYearsFile, 'utf8')) : {};

/* 资料日期：zone01-fleet.json 没有日期元数据，取车队库的抓取时间（不是打包当天），
   只写 YYYY-MM-DD，页面按手机本地日期判断是否超过 90 天；解析失败留空，页面按灰色处理。 */
const dataDate = /^\d{4}-\d{2}-\d{2}$/.test(String(fleet.fetchedAt || fleet.builtAt || '').slice(0, 10))
  ? String(fleet.fetchedAt || fleet.builtAt).slice(0, 10)
  : '';

const data = {
  builtAt: idx.builtAt,
  dataDate,
  fleetBuiltAt: fleet.fetchedAt || fleet.builtAt || '',
  coverage: fleet.coverage || null,
  sources: fleet.sources || [],
  stops,
  lines,
  fleet: fleetCompact,
  modelIds,
  zone01: z01,
  tramModels,
  vehPhotos: vehPhotosClean,
};

let app = fs.readFileSync(path.join(ROOT, 'web', 'app.html'), 'utf8');
/* 打包要求：不能依赖任何 CDN。把 Leaflet / MarkerCluster / GoogleMutant
   从 web/vendor 内联进单文件（离线也能开、标记与数据不崩）。 */
const vendor = (f) => fs.readFileSync(path.join(ROOT, 'web', 'vendor', f), 'utf8');
app = app.replace(/<link rel="stylesheet" href="vendor\/([^"]+)">/g, (m, f) => {
  const css = vendor(f);
  if (/<\/style/i.test(css)) throw new Error('vendor CSS 含 </style>: ' + f);
  return '<style>\n' + css + '\n</style>';
});
app = app.replace(/<script src="vendor\/([^"]+)"><\/script>/g, (m, f) => {
  const js = vendor(f);
  if (/<\/script/i.test(js)) throw new Error('vendor JS 含 </script>: ' + f);
  return '<script>\n' + js + '\n</script>';
});
if (/href="vendor\//.test(app) || /src="vendor\//.test(app)) throw new Error('仍有未内联的 vendor 引用');
// 多来源数据包优先（De Lijn / TEC / STIB / SNCB / OVapi 各自独立，绝不合并）
const multiFile = path.join(ROOT, 'data', 'sources.json');
const multi = fs.existsSync(multiFile) ? JSON.parse(fs.readFileSync(multiFile, 'utf8')) : null;
/* TEC/STIB/SNCB 的官方 GTFS 静态包里有 stop_times.txt，tools/build-line-sequences.mjs
   从它反推出「线路 → 方向 → 站序」写到这里；合并后线路详情页才有站序、站点卡才有经过线路。
   只填空的 [2]，绝不覆盖 De Lijn 由 index.json 生成的权威站序。 */
const seqFile = path.join(ROOT, 'data', 'line-sequences.json');
if (multi && fs.existsSync(seqFile)) {
  const seqs = JSON.parse(fs.readFileSync(seqFile, 'utf8'));
  let nLines = 0;
  for (const [sid, table] of Object.entries(seqs)) {
    const d = multi[sid]; if (!d || !d.lines) continue;
    for (const [rid, dirs] of Object.entries(table || {})) {
      const l = d.lines[rid]; if (!l || !Array.isArray(dirs) || !dirs.length) continue;
      if (!l[2] || !l[2].length) { l[2] = dirs; nLines += 1; }
      /* 这些来源原本只有编号没有起终点：用两个方向的终点名补一个可读的「A → B」 */
      if (!l[1]) l[1] = [...new Set(dirs.map((x) => String(x[0] || '').trim()).filter(Boolean))].join('|');
    }
  }
  if (nLines) console.log(`线路站序：从官方 GTFS stop_times 补入 ${nLines} 条（TEC/STIB/SNCB）`);
}
/* 官方线路几何（tools/build-gtfs-shapes.mjs 从完整 GTFS 包按 shape_pt_sequence 重建）。
   sources.json 里旧那份是「按经纬度排序的点」被当成轨迹顺序连起来的，会画出横穿地图的
   梳齿状长直线；同一个 shape_id 混了多个方向序列族时更会出现「前面一大段没有站点」。
   这里整体替换 shapes / lineShapes，两者必须成对替换，否则 key 对不上。 */
const shapePackFile = path.join(ROOT, 'data', 'line-shapes.json');
if (multi && fs.existsSync(shapePackFile)) {
  const packs = JSON.parse(fs.readFileSync(shapePackFile, 'utf8'));
  let n = 0;
  for (const [sid, pack] of Object.entries(packs)) {
    const d = multi[sid];
    if (!d || !pack || !pack.shapes || !pack.lineShapes) continue;
    d.shapes = pack.shapes;
    d.lineShapes = pack.lineShapes;
    n += Object.keys(pack.lineShapes).length;
  }
  if (n) console.log(`线路几何：按官方 shape_pt_sequence 重建 ${n} 条（TEC/STIB）`);
}
// 车型简写映射（构建期内联，运行时不请求）：{ "车型全名": "简写" }
// 权威来源 = data/zone01-fleet.json 每条记录的 abbr（用户在 fleet-editable.xlsx「简称」列填的），
// 同一车型必须只有一个简称；data/model-abbr.json 只作补充（旧车型名仍可被搜索命中）
const abbrFile = path.join(ROOT, 'data', 'model-abbr.json');
const abbr = Object.assign({}, fs.existsSync(abbrFile) ? (JSON.parse(fs.readFileSync(abbrFile, 'utf8')).abbr || {}) : {});
let abbrFromFleet = 0;
for (const [, zr] of Object.entries(z01Raw || {})) {
  const body = zr && String(zr.body || '').trim();
  const abbrText = zr && String(zr.abbr || '').trim();
  if (!body || !abbrText) continue;
  if (abbr[body] !== abbrText) abbrFromFleet++;
  abbr[body] = abbrText;
}
console.log(`车型简称：车队库覆盖 ${abbrFromFleet} 个车型名，内联映射 ${Object.keys(abbr).length} 条`);
/* 旧车队库兜底的记录没有 abbr 字段，用同一车型名的简称补齐，避免同车型一半有简称一半空 */
let abbrFilled = 0;
for (const [, row] of Object.entries(fleetCompact)) {
  if (!row[14] && row[0] && abbr[row[0]]) { row[14] = abbr[row[0]]; abbrFilled++; }
}
if (abbrFilled) console.log(`简称补齐：旧库兜底记录 ${abbrFilled} 条按车型名补上简称`);

/* 人工车型名覆盖：最后一道，压过上面所有来源（zone01 原名 / transphoto 俄文原名 /
   busphoto 旧库名 / normModel 自动归一）。人改过的写法必须赢过机器猜测，
   否则每次重建都会把手工修正冲掉。表在 data/model-override.json。 */
const ovFile = path.join(ROOT, 'data', 'model-override.json');
let ovApplied = 0;
let ovBodies = 0;
if (fs.existsSync(ovFile)) {
  const ov = JSON.parse(fs.readFileSync(ovFile, 'utf8')) || {};
  const byKey = ov.byKey || {};
  const byBody = ov.byBody || {};
  ovBodies = Object.keys(byKey).length + Object.keys(byBody).length;
  for (const [, row] of Object.entries(fleetCompact)) {
    const curBody = String(row[0] || '').trim();
    const curChassis = String(row[10] || '').trim();
    const curAbbr = String(row[14] || '').trim();
    /* 匹配只用「原始值」一次，不链式：避免 byBody 改了名之后又被另一条规则二次命中。
       byKey 用三段（车型||底盘||简称）而不是两段——实测有 10 组「同车型同底盘、简称不同」，
       两段键会互相覆盖，改一行等于同时改了另一行。 */
    const rule = byKey[`${curBody}||${curChassis}||${curAbbr}`] || byBody[curBody];
    if (!rule) continue;
    /* 三个字段分别判断：body/abbr 为空表示「不改」，chassis 为空字符串表示「真的清空」，
       所以底盘用 hasOwnProperty 区分「没写这个字段」和「写成空字符串」。 */
    /* body 为空表示「不改」——车型名不能是空的；abbr 为空字符串表示「真的清空简称」，
       所以两者判法不同，否则用户刻意清空简称的操作会被静默吃掉。 */
    if (Object.prototype.hasOwnProperty.call(rule, 'body')) {
      const v = String(rule.body || '').trim();
      if (v) row[0] = v;
    }
    if (Object.prototype.hasOwnProperty.call(rule, 'abbr')) {
      row[14] = String(rule.abbr || '').trim();
    }
    if (Object.prototype.hasOwnProperty.call(rule, 'chassis')) {
      row[10] = String(rule.chassis || '').trim();
    }
    ovApplied++;
  }
  console.log(`人工覆盖：${ovBodies} 条规则，命中 ${ovApplied} 条记录`);
}
/* 导出最终内嵌的车队数据，供 tools/verify-fleet.js 做入库后校验。
   校验必须盯「页面真正显示的东西」，不能只查中间文件——合并阶段才是串号、丢简称的高发地。 */
if (process.argv.includes('--dump-fleet')) {
  const dumpPath = path.join(ROOT, 'data', '_fleet-compact.json');
  fs.writeFileSync(dumpPath, JSON.stringify(fleetCompact));
  console.log(`已导出 ${path.relative(ROOT, dumpPath)}（${Object.keys(fleetCompact).length} 条）供校验`);
}
/* 官方线路几何（data/routes-min.json，GTFS shapes 简化，0.66 MB）
   → 内联为 window.ROUTES，键为 `线路号|区域码`，值为该线路各方向折线（按方向码升序）
   方向必须按 dest/code 匹配，不能只按线路号取（index 中有 217 条跨区域重号）。 */
const routesFile = path.join(ROOT, 'data', 'routes-min.json');
const routes = fs.existsSync(routesFile)
  ? JSON.parse(fs.readFileSync(routesFile, 'utf8'))
  : { meta: {}, lines: {} };
/* 与 lines 的 cleanDest 保持同一口径，否则「A > B」那条方向的官方几何会对不上 */
for (const arr of Object.values(routes.lines || {})) {
  for (const r of (arr || [])) if (r && r.to) r.to = cleanDest(r.to);
}
/* 线路记录 → `nr|ta`，供页面把 index 的 lineId 映射到几何键 */
const lineArea = {};
for (const [lineId, l] of Object.entries(idx.lines)) lineArea[lineId] = `${l.nr}|${l.ta}`;
if (multi && multi.delijn) {
  multi.delijn.lineArea = {};
  /* 必须遍历本次由 index.json 生成的 lines，不能遍历 sources.json 里的旧线路快照：
     后者是上一版 lines 的副本，新补进索引的线路会漏掉 lineArea，页面 routeDir() 查不到
     `nr|ta` 几何键，表现为「该方向暂无官方线路几何」。 */
  for (const lineId of Object.keys(lines)) {
    if (lineArea[lineId]) multi.delijn.lineArea[lineId] = lineArea[lineId];
  }
  /* data/sources.json 里的 delijn 段是上一版 index 的快照（旧 stops/lines），
     这里统一用 data/index.json 的新结果覆盖：站点、线路、车队、时间戳，避免页面拿到两套口径。 */
  Object.assign(multi.delijn, {
    stops,
    lines,
    fleet: fleetCompact,
    modelIds,
    zone01: z01,
    tramModels,
    dataDate,
    builtAt: idx.builtAt,
    fleetBuiltAt: fleet.fetchedAt || fleet.builtAt || '',
    coverage: fleet.coverage || null,
    sources: fleet.sources || [],
  });
}
const heatFile = path.join(ROOT, 'data', 'heatmap-locations.json');
const heatRows = fs.existsSync(heatFile) ? JSON.parse(fs.readFileSync(heatFile, 'utf8')) : [];

/* 摄点紧凑打包：两万多条完整对象约 6MB，压成数字数组后约 0.8MB。
   photo/thumb 都能由站点 + 照片号推出来（缩略图目录 = 照片号去掉末位左补零到 6 位，每两位一级），
   推不出来的极少数（无照片号 / 超过 6 位）原样放进 X，页面照旧能看。
   ⚠️ 缩略图主机：transphoto 不带 s1，busphoto/fotobus 带 s1（不带 s1 的 busphoto 现已 404）。 */
const THUMB_HOST = {
  'transphoto.org': 'transphoto.org',
  'busphoto.eu': 's1.busphoto.eu',
  'fotobus.msk.ru': 's1.fotobus.msk.ru',
};
function thumbUrl(site, pid) {
  const host = THUMB_HOST[site];
  if (!host) return '';
  const k = String(pid).slice(0, -1);
  if (!k || k.length > 6) return '';
  const g = ('000000' + k).slice(-6);
  return `https://${host}/photo/${g.slice(0, 2)}/${g.slice(2, 4)}/${g.slice(4, 6)}/${pid}_s.jpg`;
}
function packHeat(rows) {
  const sites = [], siteAt = new Map();
  const systems = [], sysAt = new Map();
  const R = [], X = [];
  for (const r of rows) {
    const site = String(r.site || '');
    const pid = (String(r.photo || '').match(/\/photo\/(\d+)\/?$/) || [])[1];
    const thumb = pid ? thumbUrl(site, pid) : '';
    if (!pid || !thumb || !Number.isFinite(+r.lat) || !Number.isFinite(+r.lng)) { X.push(r); continue; }
    if (!siteAt.has(site)) { siteAt.set(site, sites.length); sites.push(site); }
    const sys = String(r.system || '');
    if (!sysAt.has(sys)) { sysAt.set(sys, systems.length); systems.push(sys); }
    const rec = [+r.lat.toFixed(6), +r.lng.toFixed(6), Number(r.count) || 1, siteAt.get(site), sysAt.get(sys), +pid];
    /* 第 7 位：原链接末尾没有斜杠（fotobus 部分记录），页面照原样还原 */
    if (!String(r.photo).endsWith('/')) rec.push(1);
    R.push(rec);
  }
  return { S: sites, Y: systems, R, X };
}
const heatPack = heatRows.length ? packHeat(heatRows) : null;
const payload = '<script>window.MODEL_ABBR=' + JSON.stringify(abbr) +
  ';window.SOURCES=' + JSON.stringify(multi || { delijn: data }) +
  ';window.ROUTES=' + JSON.stringify(routes.lines) +
  ';window.LINE_MODES=' + JSON.stringify(lineModes) +
  ';window.MODEL_MODES=' + JSON.stringify(modelModes) +
  ';window.VEH_PHOTOS=' + JSON.stringify(vehPhotosClean) +
  (Object.keys(tramYears).length ? ';window.TRAM_YEARS=' + JSON.stringify(tramYears) : '') +
  (zhGeo ? ';window.ZH_GEO_DATA=' + JSON.stringify(zhGeo) : '') +
  (cityZh ? ';window.CITY_ZH_DATA=' + JSON.stringify(cityZh) : '') +
  (heatPack ? ';window.HEAT_PACK=' + JSON.stringify(heatPack) : '') + ';</script>';
if (!app.includes('<!--DELIJN_DATA-->')) throw new Error('web/app.html 缺少 <!--DELIJN_DATA--> 占位符');
const out = app.replace('<!--DELIJN_DATA-->', payload);
const outFile = argOf('out', path.join(ROOT, 'index.html'));
fs.writeFileSync(outFile, out);

const kb = (o) => (Buffer.byteLength(JSON.stringify(o)) / 1024).toFixed(0);
console.log(`手工补录车型（无 zhid 有 body）：采纳 ${manualUsed} 条`);
console.log(`有轨电车补录（src=transphoto 无 zhid）：采纳 ${tramUsed} 条`);
console.log(`无权威记录按「没有车」跳过：${ghostSkipped} 条（照片索引同步剔除）`);
console.log(`不可用来源剔除：${srcBlocked} 条（did=1903 布鲁塞尔页 · STIB 无车号可验证）`);
console.log(`体检隔离：${quarantined} 条（data/_quarantine.json，车牌/归属存疑）`);
console.log(`index.html 生成完成：${(fs.statSync(outFile).size / 1024).toFixed(0)}KB → ${path.relative(ROOT, outFile)}`);
console.log(`  站点 ${Object.keys(stops).length} (${kb(stops)}KB) / 线路 ${Object.keys(lines).length} (${kb(lines)}KB) / 车队 ${Object.keys(fleetCompact).length} (${kb(fleetCompact)}KB) / 车型 ${Object.keys(modelIds).length} (${kb(modelIds)}KB)`);
if (heatPack) {
  console.log(`  摄点 ${heatPack.R.length} 个位置（紧凑打包 ${kb(heatPack)}KB，原样保留 ${heatPack.X.length} 条）/ 系统名 ${heatPack.Y.length} 个`);
}
