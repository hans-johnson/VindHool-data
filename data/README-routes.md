# De Lijn 线路几何数据

本目录有两份可离线使用的线路几何：

| 文件 | 用途 | 体积 | 说明 |
| --- | --- | --- | --- |
| `routes.geojson.gz` | 全量参考（含所有变体，可交叉校验） | 7.07 MB | WFS Reiswegen 抓取，619 个线路号、3,869 个变体 |
| `routes-min.json` | **页面内联直接用** | 1.20 MB | 官方 GTFS `shapes.txt` 匹配 + 变体聚类 + 简化；**每个方向保留全部变体 path**，只含 `index.json` 的 361 条记录 |

`routes-geojson` 章节见文末；下面是 `routes-min.json` 的完整说明。

---

# 一、routes-min.json（页面内联用）

## 文件与规模

- 文件：`routes-min.json`（UTF-8，无空格紧凑 JSON，未压缩）
- 体积：**1,255,378 字节 = 1.20 MiB**
- 内容：**350 个键 / 714 个方向 / 1,784 条变体 path / 59,925 个点**（源 1,452,962 点，保留 4.1%）
- 生成时间：2026-11-06；GTFS feed：`20261007_20261130_003000`
- 变体规模：6,390 个候选 shape → 5,206 个变体 → 选中 1,875 条 → 合并重复后 **1,784 条 path**（714 个方向里 **499 个有 2 条以上**，中位数 2、最多 12 条）

## 结构

```jsonc
{
  "meta": { "src": "...", "feed": "20261007_...", "tol": 60, "dec": 5, "coverM": 300, "paths": 1784, "pts": 59925, ... },
  "lines": {
    "1|AN": [
      {
        "d": "0", "to": "P+R Luchtbal", "id": "10010",
        "paths": [
          { "v": "gw:delijn:100101", "t": 1180, "n": 132, "p": [[51.19928,4.39061], ...] },
          { "v": "gw:delijn:100108", "t": 210,  "n": 74,  "p": [[...], ...] }
        ]
      },
      { "d": "1", "to": "Antwerpen Zuid", "id": "10011", "paths": [ ... ] }
    ],
    "KT|OO": [ ... ]
  }
}
```

| 字段 | 含义 |
| --- | --- |
| 键 `nr\|ta` | `nr` = 线路号（原样，如 `1`、`12`、`KT`、`T1`）；`ta` = `index.json` 的区域码（`AN`/`GE`/`KE`/`LI`/`LV`/`OO`/`VR`/`WH`…） |
| `d` | 方向码（`index.json` 的 `dir.code`，同键内按 0→1 升序排列） |
| `to` | 终点站名（`index.json` 的 `dir.dest`，与 GTFS `trip_headsign` 一致） |
| `id` | `index.json` 的方向记录 id（`dirs[].id`，5 位），可据此回溯原记录 |
| `paths` | **该方向的全部变体折线**（数组，按 `t` 降序）。同一方向 1 条到 12 条不等，含分支、短程、GTFS 拆段。页面必须绘制**全部** path，只取第一条会缺分支段（旧版就是这样丢线的） |
| `paths[].v` | 变体标识 = GTFS `shape_id`（如 `gw:delijn:204286`），可回查 feed 中的 shape |
| `paths[].t` | 该变体在 feed 中的 trip 数，越大越主流（同方向第一条是主力走向，其余按 trip 降序） |
| `paths[].n` | 点数（等于 `p.length`，便于不解数组就估算体积） |
| `paths[].p` | 折线，`[[lat,lng], ...]`，已按行车方向排列（起点在前、终点在后），5 位小数 |

方向数组顺序即方向顺序；同一 `nr|ta` 下若有多条分支（如 `1|KE` 的 Beerse↔Turnhout 与 Millegem↔Mol），按 `d`、再按 `to` 排序，取用时按 `to` 区分。**`d` 不唯一**：同一 `d` 下可能有两条不同终点的记录（如 `T4|GE` 的 d0 有 `Gent Lange Steenstraat` 与 `Gent Muidebrug`），所以方向必须用 `d` + `to`（或 `id`）定位，不能只按 `d`。

页面读取示例：

```js
const data = await fetch('data/routes-min.json').then(r => r.json());
const dir = data.lines['1|AN'].find(d => d.d === '0' && d.to === 'P+R Luchtbal');

// 1) 画线：把该方向的全部 path 都画出来（分支/拆段才不会断线）
for (const path of dir.paths) drawPolyline(path.p);   // path.p = [[lat,lng], ...]

// 2) 站点归属：投影到全部 path 取最小距离；>300 m 视为偏离，不编入 1..N
const dmin = Math.min(...dir.paths.map(path => distToPolyline(stop, path.p)));
const offRoute = dmin > 300;
```

绘制样式可按 `path.t` 区分：`paths[0]` 是主力走向，其余为分支/短程/拆段，建议用同色实线全部画出（若要弱化非主线，也不要隐藏，否则会出现整段无线的观感）。

## 与 index.json 的对应

- 遍历 `index.json` 的 361 条线路 / 715 条 `dirs`，输出 **350 键 / 714 方向 / 1,784 条 path**：
  - 11 条记录与同区域同号的另一条记录合并（如 `T1|GE` 拆成 2004/2007 两条）；
  - `T1|GE` 的 d1 两个记录 `dest` 相同，去重后少 1 条（715 → 714）。
- 同一线路号跨区域重复（`1` 既是安特卫普电车，也是林堡/肯彭巴士等）：**按每条记录的站点坐标与几何的最近距离消歧**，选覆盖率最高的一组变体，不看线路号（217 条记录属于这种情况）。
- 候选 shape：按 `gr:delijn:<dir.id>` + `direction_id` 取该方向的全部 shape（合计 6,390 条）；`index.json` 中未给站点列表的 6 个方向（`T1/GE`×2、`P3/GE`×2、`T4/GE`×2）取该 route+direction 下 trip 频次最高的变体；`T4/GE/20560` 在 GTFS 里没有对应 route，按 `route_short_name` 回退到 `gr:delijn:20561`。
- **变体聚类**：同一方向的候选 shape 先按「端点 ≤40 m（含反向）、长度差 ≤20%、12 点等距采样 RMS ≤35 m」聚成一个变体（6,390 → **5,206 个变体**，trip 数累加）。
- **保留规则**（每个方向独立判断，按覆盖率降序贪心）：
  1. 该变体能把「已覆盖站」之外的新站带到 ≤300 m 内 → 保留（分支段的来源）；
  2. 或 trip 数 ≥ 该方向最高变体 trip 的 **20%** → 保留（主干变体）；
  3. 一条都没保留时退回覆盖率最高的一条。
  结果：选中 1,875 条 → 简化后按「同向、端点 ≤40 m、长度差 ≤15%、采样 RMS ≤25 m」再去重 91 条 → **1,784 条 path**。
- **方向校正**：用 `index` 的终点站名（`dir.dest`）核对折线两端，只有「一端确实贴着终点站、另一端明显更远」时才反转（1,416 条可校验、**0 条反转**、248 条因站名对不上跳过，保持 GTFS 原方向；GTFS `direction_id` 本身已与 `index` 的 `code` 对齐）。

## 简化与精度

- 每条 shape 先按 `shape_pt_sequence` 排序（GTFS 文件的行顺序不等于行车顺序，不排序会出现跳点），再做 **Douglas-Peucker，容差 60 m**（经纬度按线路首点做等距投影，距离为米制），最后按 **6 m 最小点距**抽稀。**每条 path 独立简化**，不会把分支段与主线混在一起处理。
- 校验（脚本运行时对全部 1,784 条 path 重算）：
  - 原始点到简化折线的**最大偏差 60 m**（容差 60 m 的量化上限），远小于站点归属阈值 300 m，不会改变走向；
  - 点数 **1,452,962 → 59,925（保留 4.1%）**；
  - 与 WFS Reiswegen 抽样交叉校验（每条 path 每 10 个点取 1 个，共 6,812 点）：**中位 0 m、p90 0.2 m、96.5% 的点 ≤25 m**；p99 945 m / max 3,856 m 的少数点位于 WFS 未收录的分支、短程或施工变体，属变体差异而非几何错误；
  - 输出段长 p10/p50/p90/p99/max = 168 / 478 / 1,265 / 3,557 / 16,832 m；>1 km 的段 9,615 条（占 58,141 段的 16.5%），集中在高速/干线长直线与 GTFS 源本身稀疏的路段（如 `20|LV` 的 N26），属正常压缩而非几何缺失。
- 容差对比（同脚本 `--tol`，全变体模型）：30 m → 86,471 点 / 1,753,744 B（1.67 MB）；50 m → 66,660 点 / 1,382,300 B（1.32 MB）；**60 m（当前）→ 59,925 点 / 1,255,378 B（1.20 MB）**。保留全变体后要守住 1 MB 量级，故把容差放宽到 60 m；走向偏差 ≤60 m，站点/地图观感无影响。

## 多 path 表示分支与拆段（替代旧的拼线逻辑）

GTFS 会把一条长线按路段拆成多个 `shape`，也会给同一方向的不同走向（分支、短程、绕行）各一套 shape。旧版脚本每个方向只保留「覆盖率最高的一条」，再用拼接补半线，结果分支段（如 T4 的 UZ 段）整段缺失。现在改为**每个变体各自成 path、不做合并拼接**，页面把该方向的全部 path 画出即可自然连成整线。

典型案例：

| 方向 | path 数 | 变体（trip / 点数 / 长度） | 说明 |
| --- | --- | --- | --- |
| `KT\|OO` d0 → Knokke Station | 2 | `5500822`（395 / 38 / 31.3 km）+ `5500823`（373 / 40 / 35.9 km） | Oostende→Knokke + De Panne→Oostende，接缝 Oostende `51.22777,2.92581`，**0 m** |
| `KT\|OO` d1 → De Panne Station | 2 | `5501908`（368 / 42 / 36.0 km）+ `5501909`（366 / 37 / 31.3 km） | 反向两段，接缝 `51.22783,2.92599`，**0 m** |
| `50\|GE` d0 → Brugge Station | 9 | 主力 `2500753`（287 / 29 / 22.1 km）+ `2500574`（287 / 28 / 28.2 km）+ 其他 7 条短程/分支 | 旧版只能画 Gent→Aalter 半段，现在全部 path 覆盖 Gent–Brugge |
| `T4\|GE` d0 → Gent Muidebrug | 2 | `204286`（1010 / 14）+ `200120`（70 / 7） | 第二条是 Muidebrug 分支/短程段 |
| `T4\|GE` d1 → Gent Sint-Pietersstation | 2 | `205611`（696 / 16）+ `205614`（315 / 16） | 同一走向的两个变体 |

`KT` 两端坐标 De Panne `51.07733,2.60119` ↔ Knokke `51.34157,3.28382`（d1 起终点互换）；拼接段与主线在同一点衔接，页面画两条 path 不会出现缺口。

**T4 的 UZ 段不在 feed 里**（因此没有 path 可画）：`T4|GE` d0（`id 20420`，终点 Gent Lange Steenstraat）只有 1 条 path `204286`（14 点，首点 `51.0364,3.71134`、末点 `51.05867,3.7213`）。GTFS 里 T4 的两个 route（`gr:delijn:20420` / `20561`）全部 shape 都止于 Sint-Pietersstation，**没有任何 shape 覆盖 UZ 一带**；UZ 三站距最近 path 为 607 / 977 / 1,605 m。这不是「路径数不够」造成的，只能按偏离处理（见 `index.json` 的 `dir.offRoute`）。要恢复这段线，需 feed 侧补 UZ 段 geometry，或页面改用其他源（`routes.geojson.gz` 同线路号的变体）。

## 过滤项

1. **只保留 index 里的线路**：脚本只遍历 `index.json`，不在其中的旧编号不会出现。未进入输出的编号：WFS 侧 413 个、GTFS `route_short_name` 侧 414 个；GTFS 1,864 条 route 中仅用到 714 条（电车 34、巴士 680）。
2. **退化几何**：点数 < 2 或简化后 < 2 的方向直接丢弃（本次 0 条）。
3. **施工绕行 / 回库变体**：GTFS 的 shape 没有 `INUI_/WRKN_/MRKT_/EVNT_` 这类命名（那是 WFS 的 `VARIANT` 字段）。等价处理是：同一方向的候选 shape 先聚类成变体，再按「能新增站点覆盖 → 保留」「trip 占比 ≥20% → 保留」筛选；纯绕行变体既不新增覆盖、班次也低，自然被排除（6,390 个候选 → 5,206 个变体 → 选中 1,875 条 → 去重后 1,784 条 path）。
4. **重复 path / 记录**：简化后同向、端点 ≤40 m、长度差 ≤15%、采样 RMS ≤25 m 的 path 只留一条（本次去重 91 条）；同 `nr|ta|d|to` 的 index 记录只保留一条。

## 重新生成

脚本：`build-routes-min.mjs`（仅依赖 Node 18+ 内置模块，可重跑）。

```bash
cd delijn-realtime/data
node build-routes-min.mjs                 # 首次会下载 GTFS zip（约 215 MB，Range 分块并行）
node build-routes-min.mjs --refresh       # feed 更新后强制重下
node build-routes-min.mjs --tol=60        # 换容差（当前默认/推荐 60 m）
node build-routes-min.mjs --cache=DIR     # 指定 GTFS 成员缓存目录（默认 data/.gtfs-cache）
node build-routes-min.mjs --dry           # 只算体积，不覆盖文件
```

流程：下载 `https://data.gtfs.be/delijn/gtfs/be-delijn-gtfs.zip` → 解压 `routes/trips/stops/feed_info/shapes` 五个成员到 `.gtfs-cache/`（存在则复用）→ 读 `index.json` 建候选（`route_id` + `direction_id`，无站点列表时回退 `route_short_name`）→ 载入该方向**全部**候选 shape → 变体聚类（端点/长度/12 点采样）→ 按「新增覆盖 / trip 占比 ≥20%」保留变体 → 按终点站校正方向 → 每条 path 独立 DP（tol 60）+ 6 m 抽稀 → 同向重复 path 去重 → 写 `routes-min.json`（`meta` 里带点数、体积、偏差、变体/去重统计）。

产物仍是**单文件、无空格紧凑 JSON**，页面一次 `fetch` 即可；`meta.tol` / `meta.coverM` 可用来确认当前版本参数。

## 许可与署名

- 数据源：**De Lijn GTFS Static**（<https://data.gtfs.be/delijn/gtfs/be-delijn-gtfs.zip>，发布方 De Lijn；Open Data Licentie Vlaanderen，免费使用、需署名）。
- 交叉校验用 `routes.geojson.gz`：Digitaal Vlaanderen / De Lijn – Reiswegen（ODLV）。
- 建议署名：
  > Bron: De Lijn — GTFS Static (shapes) / Digitaal Vlaanderen — Reiswegen
  > 来源：De Lijn 官方 GTFS 线路几何（Reiswegen 仅作交叉校验）
- 这是**计划线路几何**，不是实时车辆轨迹；实时位置另见 De Lijn 实时接口。

---

# 二、routes.geojson.gz（WFS 全量参考）

本目录下的 `routes.geojson.gz` 是**离线可用的 De Lijn 线路几何**，供页面在无网络 / 避免实时请求时绘制线路走向，也可用于校验 `routes-min.json`。

- 文件：`routes.geojson.gz`（gzip 压缩的 GeoJSON FeatureCollection，UTF-8）
- 体积：7,412,821 字节（7.07 MiB；未压缩 JSON 约 47.5 MB）
- 抓取时间：2026-11-06（数据快照为当日）
- 覆盖：619 个 `LIJN` 值、3,869 个变体（Feature）、2,599,606 个坐标点
- 交通方式：Bus 3,760 个变体 / Tram 109 个变体（无 Metro）

## 来源

| 项 | 值 |
| --- | --- |
| 数据源 | Digitaal Vlaanderen / De Lijn – **Reiswegen**（官方线路轨迹） |
| 接口 | OGC API Features：`https://geo.api.vlaanderen.be/Reiswegen/ogc/features/collections/Reisweg/items?f=application/json&limit=100&filter=LIJN='12'` |
| 等价 WFS | `https://geo.api.vlaanderen.be/Reiswegen/wfs?service=WFS&version=2.0.0&request=GetFeature&typeName=Reiswegen:Reisweg&outputFormat=application/json` |
| 坐标系 | EPSG:4326，坐标顺序 `[lon, lat]`，四舍五入到 5 位小数（约 1 m 精度） |
| 全量条数 | 3,970 个原始 Feature（用 `startIndex` 按 `links[rel=next]` 翻页，每页 100 条），归并后 3,869 个 |

## 结构

顶层除 `type` / `source` / `sourceUrl` / `crs` / `fetchedAt` 外，只有一个 `features` 数组。属性做了精简，用短键：

| 短键 | 含义 | 原始字段 |
| --- | --- | --- |
| `l` | 线路号（原样保留大小写，如 `12`、`X71`、`18b`、`KT`、`T1`） | `LIJN` |
| `n` | 线路名（如 `Hoboken Zwaanjes - P+R Merksem`） | `NAAMLIJN` |
| `d` | 方向名 | `RICHTING` |
| `v` | 变体名（同一方向下的不同走向 / 短程 / 绕行） | `VARIANT` |
| `t` | 交通方式：`Bus` / `Tram` | `VOERTUIG` |
| `r` | 路线 ID（同一线路不同区域会不同） | `ROUTEID` |

几何为 `MultiLineString`，每个 Feature 由原数据中 `LIJN + RICHTING + VARIANT + VOERTUIG` 相同的若干段合并而来（浏览器侧可直接把各段当折线画）。

```js
const buf = await fetch('data/routes.geojson.gz').then(r => r.arrayBuffer());
const text = await new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
const geo = JSON.parse(text);
const feats = geo.features.filter(f => f.properties.l === '10' && f.properties.t === 'Tram');
```

## 已知问题（使用时请过滤 / 注意）

1. **内部变体**：`v` 以 `INUI_`（回库/进出场）、`WRKN_`（施工绕行）、`MRKT_`、`EVNT_` 开头的变体不是正常载客走向，绘制"线路"时建议排除。全量中有 239 个这类 Feature、涉及 64 个线路号。
2. **线路号会跨区域重复**：同一 `l` 在安特卫普、林堡、西法兰德斯等地都存在（例如 `12` 同时是安特卫普电车和林堡巴士），`data/index.json` 中 361 条线路里有 **217 条**属于这种重号（同号且在 ≥2 个区域出现）。必须结合 `ta`（区域）/ 站点坐标或 `r` 才能选对，不能只按线路号取；`routes-min.json` 已用站点最近距离完成消歧。
3. **变体是分段的**：长线（如 Kusttram `KT`）同一方向被拆成 Oostende–Knokke、Oostende–De Panne 等多段，单条 Feature 不覆盖全线；需要按 dest 拼接 2 段以上。
4. 极少数线路（`1`(KE)、`438`(KE)）目前只有施工绕行变体，距离正常站点约 280–880 m。
5. 该数据是**线路级**几何（按变体归并），不是"某一趟车"的 GPS 轨迹；与 `data/fleet.json` 的车辆编号（5633 个车队号，其中 7xxx 为安特卫普电车）无法直接按线路号对应。

## 许可与署名

- De Lijn / Digitaal Vlaanderen 地理服务：**Open Data Licentie Vlaanderen（ODLV）**，免费使用，需署名。服务说明（WFS GetCapabilities）：`AccessConstraints` 指向 <https://www.vlaanderen.be/digitaal-vlaanderen/onze-oplossingen/geografische-webdiensten/gebruiksrecht-en-privacyverklaring-geografische-webdiensten>，`Fees` 为免费。
- 页面/文档中的署名建议（荷兰语原文 + 中文说明）：
  > Bron: Digitaal Vlaanderen / De Lijn – Reiswegen (OGC API Features / WFS)
  > 来源：Digitaal Vlaanderen 与 De Lijn 官方线路轨迹（Reiswegen）
- 不要把这些几何当作实时位置数据；实时车辆位置来自 De Lijn 自身的实时接口，另有其使用条款。

## 刷新方式

1. 按 `limit=100` 抓取，跟随响应里的 `links[rel=next]`（`startIndex += 100`），直到返回空数组（当前全量 3,970 条）。
2. 对每个 Feature：`properties.LIJN + RICHTING + VARIANT + VOERTUIG` 作为归并键，把 `geometry.coordinates`（`MultiLineString` 的分段）累加；坐标四舍五入到 5 位小数并去掉相邻重复点。
3. 按 `l`（自然排序）→ `v` 排序，输出精简属性 `{l,n,d,v,t,r}` 的 FeatureCollection，`gzip -9` 压缩为 `routes.geojson.gz`。
4. 校验：与 `data/index.json` 的 `lines[*].nr` 做大小写不敏感匹配；用 `index.json.stops` 的站点坐标计算站点到几何的最近距离中位数（当前 350/361 条可校验，其中 345 条 ≤ 25 m）。

---

# 三、index.json 站点补全（配套改动）

页面站点库原先只保存少量站点坐标（安特卫普电车为主），Kusttram 68 站的绝大多数只有 id、没有坐标和站名，导致地图上只落下两个点。`backfill-stops.mjs` 用官方数据把**被 `index.json` 引用的所有站点**补齐。

## 数据源

| 用途 | 源 | 字段 |
| --- | --- | --- |
| 坐标 + 站名（主） | De Lijn GTFS Static `stops.txt` | `stop_code` = `index` 站点 id；`stop_lat` / `stop_lon` / `stop_name` |
| 城市（`p` 字段） | Digitaal Vlaanderen **Haltes** OGC API（`collections/Halte/items`，CSV，`startIndex` 分页 10,000/页，共 29,351 条） | `STOPID` = `index` 站点 id；`NAAMGEM` |
| 坐标兜底 | 同上 | `SHAPE` 的 `POINT (lon lat)` |

站点 id 与 `STOPID`/`stop_code`（均为 6 位数字）一一对应，直接按 id 连接；GTFS `stops.txt` 没有城市字段，故城市取 Haltes。

## 结果（2026-11-06）

- 备份：`index.backup-2026-11-06.json`（793,443 B，写入前完整副本）。
- `stops` 条目：**6,365 → 19,089**（新增 12,724；另有 1,144 个原有条目补齐坐标，站名/城市一并写入）。
- `index.json` 体积：**793 KB → 1,883,978 B（1.88 MB）**；页面若要内联，`routes-min.json`（1.20 MB）+ `index.json`（1.88 MB）合计约 3.08 MB（未压缩）。
- 被线路引用的**唯一站点 16,663 个**：有坐标 **2,902（17.4%）→ 16,656（99.96%）**。
- Kusttram：`5500` d0 9/68 → **67/67**，`5501` d1 2/68 → **67/67**（合计 11/136 → 134/134），全部带站名与城市。
  - `5500` 的 `516420 Westende Bad Tramperron 3`、`5501` 的 `510032 Oostende Station tramperron 2` 都是同一物理站的站台记录，已在构建阶段合并（见下文「重复站台合并」）。
- 除 KT 外的其余线路（唯一站点 16,534 个）：有坐标 **2,893（17.5%）→ 16,527（99.96%）**。
- 站名缺失 0；有坐标但缺城市 10 个（`104227/104228 Wiekevorst Eendenlaan`、`202007/203007 Gent Tolhuisbrug`、`202009/203009 Gent Limbastraat`、`202011/203011 Gent Meulestedebrug`、`212071/213071 Gent Wiedauwkaaibrug`，均为原有条目，未做城市推断）。
- 仍无坐标 **7 个**：`105010`、`102715`、`105000`、`201013`、`200013`、`502044`、`507044`（GTFS 与 Haltes 均查不到，应是页面侧历史 id）。

### 重复站台合并（Westende Bad / Oostende）

De Lijn 线路页原始数据会把同一物理站的不同站台列为独立记录。构建时按下面的通用规则合并（已固化在 `tools/build-index.js` 的 `mergePlatformStops()`，重跑不会带回）：

> 站名去掉站台后缀后相同、坐标相距 ≤ 50 m、`stop_desc` 相同且 `platform_code` 不同的记录，视为同一物理站；合并后只保留一条，站台号写入副字段。

| id | 站名 | 坐标 | GTFS `platform_code` | 出现于 |
| --- | --- | --- | --- | --- |
| `506420` | Westende Bad | 51.16929, 2.77607 | 空 | `5500` d0（保留，正线通过站，6 趟实时班次） |
| `516420` | Westende Bad Tramperron 3 | 51.16911, 2.77643 | `3` | `5500` d0（合并到 `506420`，`pc:"3"`） |
| `501420` | Westende Bad | 51.16921, 2.77564 | 空 | `5501` d1（反方向站台，本身无重复，保持独立） |
| `501509` | Oostende Station | 51.22802, 2.92621 | 空 | `5501` d1（保留，`pc:"2"`） |
| `510032` | Oostende Station tramperron 2 | 51.22804, 2.92576 | `2` | `5501` d1（合并到 `501509`，相距 31 m） |

结果：

- `5500` d0：`dirs[0].stops` 68 → **67** 条，编号 1..67（Westende Bad 为第 24 站，Westende Bellevue 顺延为第 25 站）。
- `5501` d1：`dirs[0].stops` 68 → **67** 条，编号 1..67（Oostende Station 为第 30 站）。
- 字段契约：合并发生时 `dir.pc` 才出现，`{ 保留站 id: "站台号" }`；多个站台合并到同一条时用逗号连接（如 `"3,4"`）。本次重建共 19 条线路 / 19 个方向带 `pc`。
- `stops` 全量表**不合并**：`stops["516420"]`、`stops["510032"]` 仍在（坐标/站名/城市不变，总数 19,089），实时班次与「N 号站台发车」仍能按 id 解析。
- 页面若需要展示站台号，应把 `pc` 读作站名副标题（如「Westende Bad · 3 号站台」），不要作为独立站点编号。
- 备份：`index.backup-2026-11-06-before-kt-merge.json`（手动修正前）；`index.backup-2026-11-06.json`（backfill 前）。

站点条目结构不变：`stops[id] = { n: 站名, p: 城市, lat, lon }`。

### 偏离站（`dir.offRoute`）

原始数据把某方向的站点列在 `dir.stops` 里，但该站可能不在任何一条几何 path 上（如分支段在 feed 中缺失）。构建/校正时把这类站从站序移出，另存到 `dir.offRoute`：

```jsonc
"2042": { "dirs": [ { "code": "0", "dest": "Gent Lange Steenstraat", "stops": [ ... 19 条 ... ],
  "offRoute": [
    { "id": "201341", "n": "Gent Sint-Pietersaalststraat", "m": 607 },
    { "id": "201342", "n": "Gent Krijgslaan",             "m": 977 },
    { "id": "212179", "n": "Gent UZ",                     "m": 1605 }
  ] } ] }
```

| 字段 | 含义 |
| --- | --- |
| `offRoute[].id` | 站点 id（仍在 `stops` 全量表里，可正常取坐标/站名） |
| `offRoute[].n` | 站名（冗余一份，页面不必再查 `stops`） |
| `offRoute[].m` | 该站到该方向**全部 path** 的最小距离（米）；判定口径与页面一致：`min over paths` > 300 m 即偏离 |

规则：

- `dir.stops` 只保留能编入 1..N 的站（距离 ≤300 m），编号连续；`offRoute` 的站**不参与编号**，页面应单独列出（如「偏离轨迹」分组，附距离），不要插进站序。
- 只有 `dir.offRoute` 出现时才说明有偏离站；没有该字段就表示该方向所有站都在 300 m 内。
- 当前实例：`T4` / `2042` d0（Gent Lange Steenstraat）由 22 站改为 **19 站（编号 1..19 连续）**，`offRoute` 3 站如上。原因是 GTFS 没有 UZ 段几何（见前文「多 path 表示分支与拆段」），不是站点坐标错误。
- `offRoute` 是**几何复核结果**，不在 `tools/build-index.js` 里生成（该脚本只抓线路/站序、合并站台、补坐标）；重建 index 后需单独按 `routes-min.json` 的全部 path 投影复核一遍，把 >300 m 的站移入 `offRoute`。

## 重新生成

脚本：`backfill-stops.mjs`（仅依赖 Node 18+ 内置模块）。

```bash
cd delijn-realtime/data
node backfill-stops.mjs --dry                     # 只统计，不写文件
node backfill-stops.mjs                           # 备份后写回 index.json
node backfill-stops.mjs --gtfsCache=DIR           # 复用已解压的 stops.txt
```

行为：只补「缺条目或无坐标」的站点，已有坐标原样保留；写回前生成 `index.backup-<YYYY-MM-DD>.json`；输出紧凑 JSON（`JSON.stringify`，无空格）。可重跑，重复执行不会重复新增。

## 许可与署名

- GTFS Static：De Lijn / ODLV；Haltes：Digitaal Vlaanderen / De Lijn（ODLV）。
- 建议署名：
  > Bron: De Lijn — GTFS Static (stops) / Digitaal Vlaanderen — Haltes
  > 来源：De Lijn 官方站点数据（GTFS stops 与 Haltes）
