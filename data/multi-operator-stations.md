# 比利时多运营商站点库 · 集成说明

生成时间：2026-11-07T05:38:49Z　生成脚本：`_build/final.mjs`（Node 24，流式解析 GTFS CSV）

> 本文件只描述**数据契约与接入点**。本次交付**未修改** `web/app.html`、`index.html`、`tools/build-web.js` 及 Android 产物。

## 1. 交付物

| 文件 | 体积 | 内容 |
|---|---|---|
| `data/sncb-stations.json` | 229 KB | 581 个 SNCB/NMBS 铁路车站（点位） |
| `data/stib-metro.json` | 47 KB | STIB 4 条 metro + 2 条 premetro 的 line/polyline + 67 座地下车站 |
| `data/multi-operator-stations.md` | 本文件 | 字段契约、覆盖率、合并策略、叠加与点击容差、接入点、未覆盖范围 |

几何来源：STIB 官方 GTFS `shapes.txt`（mirror 与官方 feed 同为 14,761,056 B），按 `shape_pt_sequence` 排序后 Douglas–Peucker 0.00012°（约 13 m）简化，坐标统一 WGS84。SNCB 官方 GTFS **不含 `shapes.txt`**，因此本库只提供车站点位，不提供铁路线几何。

## 2. 字段契约

### 2.1 `sncb-stations.json`

```
{ meta: {...}, stations: { "sncb:<站号>": 车站对象 } }
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | SNCB 站号（原 GTFS 父站 `S8811304` → `8811304`） |
| `op` | string | `"sncb"` |
| `md` | string | `"rail"` |
| `nm.main` | string | GTFS 主站名（原样，多为荷/法语） |
| `nm.fr` / `nm.nl` / `nm.en` | string\|null | 法/荷/英名；来自 GTFS `translations.txt`，缺失补 OSM `name:fr/nl/en`（250 m 内），再缺为 null |
| `zh` | string\|null | 中文名；**不臆造**，缺失即 null |
| `zhSrc` | string | `manual-common` 人工常用译名 / `zh-geo:city(Q…)`·`station(Q…)`·`compose(…)`·`geom(Q…)`·`city-component(Q…)` 取自项目内 `data/zh-geo.json`（Wikidata QID 可追溯） / `derived:city-zh(wikidata)` / `missing` |
| `lat` / `lon` | number | WGS84，5 位小数（约 1 m） |
| `pl` | number | 有 `platform_code` 的月台数（GTFS 子站点计数） |
| `ln` | string[] | 经停线路类别 `IC/L/S1/S5/P/T/EXT…`（按班次降序，最多 12） |
| `trips` | number | 经停班次数（用于排序/热度） |
| `hub` | string\|null | 同站锚点：铁路/地铁 ≤300 m、公交/电车 ≤120 m 内最近的别家站点，如 `dl:101235` （详见第 4 节） |
| `near` | array | ≤300 m 的其他运营商站点，按距离升序，最多 10 条 |

`near[]` 元素：`{op:"dl"|"stib", id, n, p?, md, d}`（`d` 为米，四舍五入）。

### 2.2 `stib-metro.json`

```
{ meta: {...}, lines: { "1": 线路对象, ... }, stations: { "stib:<站id>": 车站对象 } }
```

线路对象：

| 字段 | 说明 |
|---|---|
| `id` | 线路号（`1/2/5/6` 为 metro，`4/10` 为 premetro） |
| `op` / `md` | `"stib"` / `"metro"`\|`"premetro"` |
| `long` | GTFS `route_long_name`（如 `GARE DU NORD - STALLE (P)`） |
| `color` / `text` | 取自 GTFS `route_color`/`route_text_color`，可直接用于画线 |
| `dirs[].d` | 方向 0/1 |
| `dirs[].to` | 该方向最常见的 trip_headsign |
| `dirs[].paths[]` | `{v:shape_id, t:该 shape 班次数, n:简化后点数, km:长度, p:[[lat,lng]…], st:[站id…]}` |

`paths[]` 按班次数取每方向前 2 条，与原 `routes-min.json` 的“每方向多 path 全画”约定一致。`p` 已按行进方向排序，可直接 `L.polyline(p)` 绘制；`st` 是该 shape 依次经过的车站（可直接用于“点线选中后高亮站点”）。

车站对象与 SNCB 同构（`md` 为 `metro`/`premetro`，`pl` 为子站台数，`ln` 为所属线路）。

## 3. 条数与字段覆盖率

### SNCB（共 581 站）

| 指标 | 数量 | 覆盖率 |
|---|---|---|
| 有坐标 | 581 | 100% |
| `nm.fr` | 88 | 15% |
| `nm.nl` | 580 | 100% |
| `nm.en` | 576 | 99% |
| `zh` | 411 | 71% |
| 月台数 `pl`>0 | 556 | 96% |
| 经停线路 `ln` | 581 | 100% |

### STIB（共 67 站 · 6 条线）

| 线路 | 类型 | 端到端长约 | 车站数 | path 数 | 简化后点数 | 颜色 |
|---|---|---|---|---|---|---|
| 1 | metro | 12.48 km | 21 | 4 | 184 | #B5378C |
| 2 | metro | 10.27 km | 19 | 4 | 124 | #ED6C23 |
| 4 | premetro | 5.79 km | 10 | 4 | 87 | #EA4F80 |
| 5 | metro | 18.23 km | 28 | 4 | 219 | #F6A90B |
| 6 | metro | 15.46 km | 26 | 4 | 177 | #0066A3 |
| 10 | premetro | 11.54 km | 6 | 4 | 159 | #8F4199 |

中文名覆盖：STIB 63/67（94.0%），SNCB 411/581（70.7%）。

**关于中文名**：本机网络下 Wikidata SPARQL 不可用、Overpass 抓取的比利时 462 个 `railway=station` 中 `name:zh` 命中 0 条，因此中文名全部来自项目内已有索引，按以下优先级取值，每条都写 `zhSrc`：

1. `_build/zh-manual.json` 人工常用译名（21 条；布鲁塞尔南/中/北站、安特卫普中央站、根特圣彼得站、列日吉耶曼站、沙勒罗瓦中央站、那慕尔站等）→ `manual-common`；
2. `data/zh-geo.json`（另一会话产出的中文地名别名索引，1,194 条，带 Wikidata QID）整名匹配 → `zh-geo:city|station(Q…)`；
3. 由该索引合成：方位后缀（`-Zuid/Sud/Midi → 南` 等）、两个已收录地名拼接、`*-Frontière → *边境站` → `zh-geo:compose`；
4. 站名等于“双段式市镇名”中的一段时取该段（如 Knokke ⊂ Knokke-Heist、Boitsfort ⊂ Watermael-Boitsfort），并要求 8 km 内 → `zh-geo:city-component(Q…)`；
5. 400 m 内有同名（前 4 字符 / 包含关系）的车站条目 → `zh-geo:geom(Q…)`；
6. 站名恰为城市名 → `derived:city-zh(wikidata)`。

仍无法可靠匹配的保持 `null` + `zhSrc:"missing"`，**未做机器音译硬造**。第 2–6 步的 QID 可直接回查 Wikidata，日后有更好的中文数据时按同一 `zhSrc` 字段替换即可。

## 4. 与 De Lijn 站点库的合并策略

现有 `data/index.json`：19089 个 stop（其中 16660 个被线路引用）、361 条线路（`stops[id]={n,p,lat,lon}`，线路 `m` 字段区分 tram/bus）。

**不做几何合并，只做“同站识别 + 并列展示”**，理由：跨运营商坐标天然差几十米，强行合并会丢方向/月台信息，也会把不同运营商的线路号混在一起。

| 半径 | 含义 | 用法 |
|---|---|---|
| 同一物理站点 | 铁路/地铁之间 ≤300 m（大型车站出入口相距可达 200 m 以上）；公交/电车站 ≤120 m | 写 `hub`（如 `dl:101235`），卡片上**并列展示**两家线路，不合并成一条 |
| 步行可达的换乘 | SNCB 300 m / STIB 200 m 内、但不满足上一条 | 写进 `near`，卡片显示“可换乘：De Lijn 巴士（45 m）” |
| >300 m | 不相关 | 不记录 |

- SNCB 用 300 m、STIB 用 200 m（地下站出入口与地面巴士站通常 50–150 m）。
- SNCB↔STIB 之间用 350 m 交叉比对，`near` 里会同时出现 `op:"stib"` 条目。
- 命中统计：232 个站（SNCB+STIB）在 300/200 m 内找到 De Lijn 站点，其中 193 个可判为同站（写 `hub`）；`near` 共收录 855 条 De Lijn 站点关系。
- `hub` 取值规则：铁路/地铁/预地铁之间 ≤300 m 即视为同站（如布鲁塞尔南站 ↔ STIB `GARE DU MIDI` 相距 149 m）；普通公交/电车站 ≤120 m。

示例（真实记录，取自 `sncb-stations.json`）：

```json
{
 "id": "sncb:8814001",
 "nm": {
  "main": "Bruxelles-Midi",
  "fr": "Bruxelles-Midi",
  "nl": "Brussel-Zuid",
  "en": "Brux.-Midi/Brus.-Zuid"
 },
 "zh": "布鲁塞尔南站",
 "hub": "stib:42",
 "near": [
  {
   "op": "stib",
   "id": "42",
   "n": "GARE DU MIDI",
   "md": "metro",
   "d": 149
  },
  {
   "op": "dl",
   "id": "307920",
   "n": "Sint-Gillis Engeland",
   "p": "Sint-Gillis",
   "md": "bus",
   "d": 161
  },
  {
   "op": "dl",
   "id": "307925",
   "n": "Brussel Zuid perron 14",
   "p": "Sint-Gillis",
   "md": "bus",
   "d": 202
  },
  {
   "op": "dl",
   "id": "307943",
   "n": "Brussel Zuid perron 13",
   "p": "Sint-Gillis",
   "md": "bus",
   "d": 215
  }
 ]
}
```

卡片建议渲染顺序：**本运营商 → hub 同站（合并成一张卡的两栏）→ near 换乘列表**。

## 5. 底图叠加：数据结构、图层顺序、点击容差

### 5.1 图层顺序（从下到上）

| z | Leaflet pane | 内容 | 说明 |
|---|---|---|---|
| 200 | `tilePane` | 现有底图瓦片 | 不变 |
| 400 | `overlayPane` | De Lijn 官方线路几何（`L.polyline(...).addTo(mapLayer)`，`interactive:false`） | 不变 |
| **405** | `metroLine`（新建） | **STIB metro/premetro 线** | 必须新建 pane，单纯 `addTo(mapLayer)` 会被现有线路的绘制顺序压住 |
| **610** | `opStations`（新建） | **STIB / SNCB 车站圆点** | 高于 `markerPane`(600)，保证同站时站点卡优先于 De Lijn 图钉 |
| 600 | `markerPane` | De Lijn 停车点图钉、车辆 | 不变 |
| 650/700 | `tooltipPane`/`popupPane` | 站名标签、卡片 | 不变 |

线与站都不参与地图原生 click（`interactive:false` / `bubblingMouseEvents:false`），命中统一由 §5.2 的像素判定负责，避免 SVG 抢走 De Lijn 的 `map.on('click')`。

### 5.2 命中容差（按屏幕像素算）

现有 `inspectStopRadius()` 是按**米**给的（17 级 40 m / 15 级 80 m / 其余 150 m），窄屏手指点线在这种度量下很难命中，必须改成像素：

- 线：`tol = 22 px`（手指 44 px 直径的一半，另加 4 px 线宽的视觉冗余）
- 车站：`tol = 22 px`，与现有站点卡的 40 m 半径取 `max(40m, 22px→米)`
- 换算：`radiusMeters = tolPx * (40075 / (256 * 2^zoom)) * cos(lat)`（Web Mercator 每像素米数），或直接用 `map.distance(latlng, latlngOfPixel(tolPx))`
- 线判定用 `L.LineUtil.pointToSegmentDistance(px, p1px, p2px)`：把 `path.p` 投到屏幕坐标后逐段算距离，取最小值，**不依赖缩放级别**
- 命中优先级：车站 > 线 > De Lijn 站点（同一像素内同时命中时，车站优先，线与站点按距离）

选中态：点线 → `line.dirs[].paths` 高亮 + 该线全部车站加粗；点站 → 打开站点卡，卡内显示 `nm/zh/lat/lon/pl/ln` 与 `near`。

### 5.3 数据加载方式

由 `tools/build-web.js` 构建期内联为 `window.SNCB_STATIONS` / `window.STIB_METRO`，与 `window.ZH_GEO_DATA` 同一段 `<script>`，**不要运行时 `fetch`**：本项目要能直接以 `file://` 打开单文件，fetch 本地 JSON 会被 CORS 拦。具体改动见 §6.1。

## 6. 接入点（可直接执行的改动；行号对应生成时的 `tools/build-web.js` 与 `web/app.html`）

> **先纠正一个函数名**：`web/app.html` 里**没有** `fetchPoiInspect()`。现有点击链路是
> `map.on('click')`（1570）→ `inspectMapAt(latlng)`（1789）→ `nearestStopAt(at, inspectStopRadius())`（1604 / 1598）→ 命中 `showStationCard(at, st)`（1643）；未命中 `fetchPhoton(at, token)`（1761）→ `showPoiCard(at, pois)`（1729）。
> 所以“与站点库查表合并”= 在 `inspectMapAt` 里、`nearestStopAt` **之前**插入运营商库命中，而不是另起一套点击监听。

### 6.1 `tools/build-web.js`：内联两个 JSON（3 处）

1. 在 `const cityZh = …`（第 156 行）之后追加读取：
```js
const sncbFile = path.join(ROOT, 'data', 'sncb-stations.json');
const sncbStations = fs.existsSync(sncbFile) ? JSON.parse(fs.readFileSync(sncbFile, 'utf8')) : null;
const stibFile = path.join(ROOT, 'data', 'stib-metro.json');
const stibMetro = fs.existsSync(stibFile) ? JSON.parse(fs.readFileSync(stibFile, 'utf8')) : null;
```
2. 在 payload 拼接段（第 231–238 行）里，紧跟 `window.CITY_ZH_DATA` 那一项之后、结尾 `+';</script>'` 之前，追加两项：
```js
(sncbStations ? ';window.SNCB_STATIONS=' + JSON.stringify(sncbStations) : '') +
(stibMetro ? ';window.STIB_METRO=' + JSON.stringify(stibMetro) : '') +
```
   拼接顺序无所谓，但两项必须在同一个 `<script>` 里、且在 `;</script>` 之前。
3. 不动 `<!--DELIJN_DATA-->` 占位符（第 239–240 行）、不动 stops/lines 紧凑化逻辑。两文件当前 234 KB + 48 KB，内联后 `index.html` 约增 283 KB。

### 6.2 `web/app.html`：数据句柄、pane 与图层（4 处）

1. **数据句柄**：第 986 行 `if (window.zhGeoInit && window.ZH_GEO_DATA) …` 之后加：
```js
const SNCB_LIB = (window.SNCB_STATIONS && window.SNCB_STATIONS.stations) || {};
const STIB_LIB = window.STIB_METRO || { lines: {}, stations: {} };
```
2. **自定义 pane 与常驻图层**：第 1566 行 `mapMarks = L.layerGroup().addTo(map);` 之后加：
```js
map.createPane('metroLine');  map.getPane('metroLine').style.zIndex = 405;   // > overlayPane(400)
map.createPane('opStations'); map.getPane('opStations').style.zIndex = 610;  // > markerPane(600)
metroGroup = L.layerGroup().addTo(map);
opStationsGroup = L.layerGroup().addTo(map);
```
   并在第 1596 行 `let objPopup = null, …` 同一行补充声明 `let metroGroup = null, opStationsGroup = null;`。
3. **绘制函数**：新增 `function drawOperatorOverlay()`，放在 `inspectMapAt` 之前（第 1788 行 `}` 与 1789 行之间）。规则：
   - 线：只遍历 `STIB_LIB.lines` → `line.dirs` → `d.paths`，`L.polyline(path.p, {pane:'metroLine', color:line.color, weight:4, opacity:.9, interactive:false, bubblingMouseEvents:false}).addTo(metroGroup)`；颜色直接用数据里的 `line.color`。
   - 站：`STIB_LIB.stations` 与 `SNCB_LIB` 统一 `L.circleMarker([s.lat, s.lon], {pane:'opStations', radius:4, weight:1, color:'#fff', fillColor: s.op === 'sncb' ? '#0B4EA2' : '#B5378C', fillOpacity:.95, interactive:false, bubblingMouseEvents:false}).addTo(opStationsGroup)`；圆点**不绑 tooltip**（648 个常驻标签会压住底图），站名只在卡片里显示。
   - **SNCB 无几何（只有站、没有线）**：`SNCB_LIB` 只有 `stations`，没有 `lines`。代码结构必须是“线循环只跑 `STIB_LIB.lines`；SNCB 只跑车站循环”。**不要**用相邻站坐标连成折线——GTFS 无 `shapes.txt`，连站会画出穿越街区的直线，属于错误几何。
   - 调用点：`initMap()` 末尾、第 1590 行 `return map;` 之前加 `drawOperatorOverlay();`。
4. **生命周期**：`clearMap()`（1799）只清 `mapLayer`/`mapMarks`/`nearLayer`；**不要**把 `metroGroup`/`opStationsGroup` 加进去。城市覆盖层应常驻，`doLine()` 切换 De Lijn 线路时不清。

### 6.3 `web/app.html`：像素命中与查表合并（3 处）

1. **容差固定 22 px**。新增 `function nearestOperatorAt(at)`，放在 `nearestStopAt` 之后（第 1614 行）：
```js
const TOL_PX = 22;   // 手指 44 px 直径的一半，另加 4 px 线宽冗余
const cp = map.latLngToContainerPoint(at);
```
   - 站：`cp.distanceTo(map.latLngToContainerPoint([s.lat, s.lon])) <= TOL_PX`；先取 `md==='rail'|'metro'|'premetro'`，再取 tram/bus。
   - 线：把 `path.p` 逐点 `map.latLngToContainerPoint`，用 `L.LineUtil.pointToSegmentDistance(cp, aPx, bPx)` 对每段求距离取最小，`<= TOL_PX` 即命中；**不要**用米制半径判断线。
   - 返回 `{type:'station'|'line', rec, line?, d}`；同一像素内站点优先于线。
2. **合并进现有查表**：`inspectMapAt`（1789）函数体最前面、`const token = ++objSeq;` 之后插入：
```js
const hitOp = nearestOperatorAt(at);
if (hitOp) { showOperatorCard(at, hitOp); return; }
```
   优先级即：运营商库（22 px）→ De Lijn 站点（`inspectStopRadius()` 40/80/150 m）→ Photon。不要插在 `nearestStopAt` 之后：铁路站 300 m 内的公交站会先把点击吃掉。
3. **卡片函数**：新增 `function showOperatorCard(at, hit)`，插在 `showStationCard` 之后（第 1666 行 `}` 与 1667 行 `function poiCat` 之间），复用 `openObjCard(at, html, bind)`（1615）：
   - `type:'station'`：徽标（SNCB 蓝 / STIB 紫）、主标题 `zh || nm.main`、副标题 `nm.main` + `nm.nl/fr/en`、`pl` 月台、`ln` 线路类别；`near` 按 `op` 分组，`d<=120`（公交/电车）或 `d<=300`（轨道）标为“同站”，其余“换乘”。
   - `type:'line'`：线路号 + `long` + 色条 + 该线全部车站列表，点站 → 递归 `showOperatorCard(at, {type:'station', rec:…})`。
   - `showStationCard`（De Lijn）模板保持不变。

### 6.4 交互细节与回归点

- `map.on('click')`（1570）里的 `t.closest('.leaflet-marker-icon,.leaflet-popup,.leaflet-control')` 只挡 DOM marker；圆点是 SVG `<path>`，挡不住。因此 `drawOperatorOverlay` 里的圆点必须 `interactive:false`，命中完全交给 6.3；若想让圆点自己开卡，则必须 `L.DomEvent.stopPropagation(ev)` + `bubblingMouseEvents:false`，否则会“开运营商卡后又开 Photon 卡”。
- 屏幕坐标随缩放/平移变化：`nearestOperatorAt` 每次现算即可（6 条线 × 4 path × ≤220 点 ≈ 5,000 次距离计算，单次 < 1 ms），不需要缓存；若加缓存，要在 `zoomend`/`moveend`（1567–1568）里失效。
- 低缩放（z<10）581 个铁路点偏密：可在 `syncLabels()`（1828）里按 `map.getZoom()` 调 `opStationsGroup` 的透明度/半径，但不要 `removeLayer`，否则“看到的点”和“能点的站”会不一致。
- 点击后不要 `setView` 跳转；保持现有 “弹出 popup 在点击点” 的行为，仅当用户在卡内点站名时再执行 `doStop`/`doLine`。

## 7. 未覆盖范围

- **TEC**（瓦隆大区巴士）：未收录。瓦隆的火车站有 `near` 但不会有 TEC 条目。
- **STIB 的 tram/bus**：只做了地铁与 premetro（4/10），其余 18 条 tram、65 条 bus 未进库。
- **De Lijn**：沿用现有 `index.json`，未重新抓取。
- **SNCB 的铁路线几何**：官方 feed 无 `shapes.txt`，所以铁路只有点位，没有“线路画在底图上”。
- **跨境站**：GTFS 里含 London St Pancras、Hamburg-Harburg 等，已按比利时经纬度范围（49.3–51.65 / 2.3–6.5）过滤。
- **中文名**：SNCB 411/581（70.7%）、STIB 63/67（94.0%）；剩余 `missing` 多为无 Wikidata 中文标签的乡村小站，按约定保持 `null`，不音译硬拼。

## 8. 已知限制

- SNCB 的 `nm.en` 来自 GTFS 翻译，部分为缩写（`Brux./Brus.-Luxemb.`），展示时可回退到 `nm.main`。
- SNCB 的法语名只在“主站名本身是法语”或 OSM `name:fr` 命中时存在；法兰德斯各站的 `nm.fr` 可能为 null。
- `ln` 是**服务类别**（IC/L/S/P/T/EXT），不是线路编号；SNCB 本身没有“线路号”概念。
- STIB 线条颜色取自 feed `route_color`（如 1 号线为 `#B5378C`），与部分官方示意图配色不一致，以 feed 为准。
- premetro 判定为数据驱动的手工规则（见 `stib-metro.json.meta.premetroRule`），非官方字段。
