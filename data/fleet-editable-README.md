# 车队库可编辑表（fleet-editable）使用说明

本目录下三件套：

| 文件 | 用途 |
|---|---|
| `fleet-editable.xlsx` | 用 Excel 手改的正式表（一行一台车，冻结首行、带筛选） |
| `fleet-editable.csv` | 同内容 UTF-8 带 BOM 版，给表格工具/脚本用 |
| `zone01-fleet.json` | 数据源本体，导入脚本写回的目标，**不要手改** |

表的行来自 `zone01-fleet.json` 的 5,634 个车号（含 331118）。原始值原样导出，没有清洗。

## 一、可以直接改的列（写回 `zone01-fleet.json`）

改完保存，跑 `node tools/import-fleet.js` 即写回；只有**非空单元格**会覆盖，留空保持原值。

| 列名 | JSON 字段 | 说明 |
|---|---|---|
| 车号 | （记录的 key） | **不要改**，导入靠它定位；改了等于换车 |
| 车牌 | `plate` | 原值如 `2-EET-097`；zone01 空白时才会回退旧库 |
| 运营商 | `operator` | zone01 的车主/运营方原字符串 |
| 简称 | `abbr` | 只用于地图标签 / 地图车辆图标 / 地图弹卡车号右侧的车型简称（如 `Citea 3`、`A12`、`Jon`）；留空则回落到车型全称 |
| 车型(body) | `body` | 车型全称（详情页展示），不归一、不纠正拼写 |
| 底盘(chassis) | `chassis` | zone01 底盘原值；填了值才在列表第三段显示，清空则不显示 |
| 服役起 | `from` | `YYYY-MM-DD`；电车为空 |
| 服役止 | `to` | `YYYY-MM-DD`；空 = 仍在役 |

简称是**展示层**的短名：现在只用于地图标签、地图车辆图标与地图弹卡的车号右侧；列表 / 卡片显示
「车型全称（已含底盘品牌）· 底盘（表里填了才写）」，车辆详情页名称行显示「车型全称 · 车牌」，
选中行的展开明细显示「车牌 · 年份 · 注册地」原文，这些列表/卡片位置都不再出现简称。
地图车辆图标查不到车型时回落线路号，并用浅绿(巴士)/浅蓝(有轨电车)底色区分，与列表徽章一致。
车型全称按 `body` **原样输出**（旧 `dispModel()` 缩写规则只留给地图回落），品牌前缀不会被剥掉。
2026-11-07 新表已把 4,628 条只写品牌/系列名的底盘清空，剩下 378 条填了值的会显示在第三段。
同一车型（body）只能填一个简称；页面用它做搜索命中，所以简称也建议独一无二。

这些字段会直接影响界面（车型/底盘/车牌/运营商/服役起止）。状态（在线/在册未上线/退役）也影响界面，
但它存在 `details.json` 里，不在 `zone01-fleet.json`，**本表的状态列只读**，改它不会生效。

## 二、只读参考列（导入时忽略）

| 列名 | 来源 | 说明 |
|---|---|---|
| 方式(公交·电车) | `src` / 车型 | `transphoto` 或有轨车型 → 电车，其余公交 |
| 状态(在线·在册未上线·退役) | `details.json` | 只读，见上 |
| 车型来源(zone01·transphoto·本地) | 推导 | `本地` = 该车号无 zone01/transphoto 记录，车型为空 |
| 照片链接 | `fotobus-by-plate.json` / 旧库 | 无照片则为空 |
| zone01 车辆页 | `zone01-fleet.json` 的 `url` | 电车这列是 transphoto 车辆页 |
| 备注 | 脚本生成 | 底盘与车型重复 / 车型缺失 / 缺车牌·缺运营商·缺底盘·缺服役起 / 与本地库冲突(…)/ 无zone01记录 |

备注只是提示，导入时原样忽略；`data/zone01-conflicts.json` 里保留了被覆盖的旧值，供追溯。

## 三、导入规则（`tools/import-fleet.js`）

- 优先读 `fleet-editable.xlsx`，不存在则退回 `fleet-editable.csv`；也可 `--in=路径` 指定。
- 按车号定位，只覆盖表中非空的「车牌/运营商/简称/车型/底盘/服役起/服役止」；
  加 `--clear-empty-chassis` 时，底盘列的空单元格会写回清空（整列作废时用）。
- 默认清洗车型全称开头连续重复的品牌词组（`Van Hool Van Hool A300` → `Van Hool A300`），
  表里仍留着 354 条这类重复值，不清洗会每次导入重新写回；`--no-dedup-prefix` 可关闭。
- 不新增、不删除字段；不动其它车号；不做数据清洗。
- 原记录为 `null` 且表里填了车型 → 按标准字段集合补建一条（`zhid/plate/body/chassis/operator/opNo/from/to/url`，`zhid` 与 `url` 为空）。
- 表里有、`zone01-fleet.json` 里没有的车号 → 跳过并报数，不擅自建记录。
- `--dry-run` 只打印将改动的条数、字段和车号，不写文件。
- Excel 把日期存成序列号（如 45251）时会自动还原成 `YYYY-MM-DD`。

## 四、命令

```powershell
cd C:\Users\PHANT\Documents\Trae-CN\delijn-realtime
node tools/import-fleet.js --dry-run     # 先看会改哪些车、哪些字段
node tools/import-fleet.js              # 写回 data/zone01-fleet.json
node tools/build-web.js                 # 重建 index.html（由界面会话执行，本表不碰构建脚本）
node tools/export-fleet-editable.js     # 需要重新生成空白表时用（会用最新 JSON 覆盖两张表）
```

注意：`export-fleet-editable.js` 会**覆盖**你正在改的表，确认已导入后再重新导出。

## 五、已知限制

- **无权威记录按「没有车」处理（2026-11-07 19:29）**：`zone01-fleet.json` 里值为 `null` 的 133 个车号，
  构建期不再回落旧 `fleet.json` 的车型（如 921095 曾被显示成 `Van Hool A12 LF E`），
  照片索引里的残留也一并剔除。在表里给这些车号填了「车型(body)」后，仍按手工补录正常显示。
- **手工补录不显示的问题已修复（2026-11-07）**：`tools/build-web.js` 现在把
  「无 `zhid` + 无 `src` + 有 `body`」的记录识别为 Excel 手工补录并采纳，
  车型/车牌/底盘/运营商/简称都会正常进 `index.html`。  判据刻意排除 `src=transphoto` 的
  无 zhid 电车记录（库中 495 条），保持原有公交/电车防串号口径不变。
  注：这 495 条电车大多已随 `fleet.json` 的 transphoto 抓取进内联；个别只在
  `zone01-fleet.json` 有记录、不在 `fleet.json` 的电车，`build-web.js` 现在会按电车
  （方式=3）兜底进内联，仅当该号不是公交时，避免公交/电车串号。验证见构建末尾
  「有轨电车补录（src=transphoto 无 zhid）：采纳 N 条」。
  验证方式：构建结束会打印「手工补录车型（无 zhid 有 body）：采纳 N 条」；
  也可用 `--out=` / `--z01=` 在临时目录做无侵入自测，不覆盖成品（见根 README 第 9 节）。
  补录记录没有 zhid，因此不生成 zone01 车辆页链接（页面不显示链接，不会拼出坏 URL）。
  当前库里 133 个 `null` 车号尚未补录，填好 Excel 后按第四节命令跑一遍即可生效。
- 状态列只读，是因为 `zone01-fleet.json` 没有状态字段；要改状态需另改 `details.json`。
- 表头列名不要改；导入靠「车号/车牌/运营商/车型/底盘/服役起/服役止」这几个表头定位列。
- `export-fleet-editable.js` 会用最新 JSON 覆盖两张表；确认已导入后再重新导出。
## 六、补录「实时在线但册里没有」的车号（2026-11-07）

`data/missing-live-vehicles.csv` 是从 `rt-cache.json` 快照导出的缺口清单：实时 1359 个车号里
604 个不在 `zone01-fleet.json`（如 678169 / 678152）。这些车没有权威车型记录，界面只能显示
「未在册」，地图图标回落线路号并用浅绿/浅蓝底；**不能按车号段推断车型**（678 段在册车辆
分属 SCANIA / Van Hool / VDL / Mercedes 等多种车型）。

补录步骤：把 CSV 里的车号粘成 `fleet-editable.xlsx` 的新行，填「车型(body)」和「简称」，
然后跑（默认不带此开关时，表里多出来的车号会被跳过，防止误增历史数据）：

```text
node tools/import-fleet.js --allow-new --dry-run   # 先看会新建哪些车号
node tools/import-fleet.js --allow-new             # 写回 zone01-fleet.json
node tools/build-web.js                           # 重建 index.html 后再同步 Android
```

`--allow-new` 只在填了「车型(body)」时才新建记录，字段集合与手工补录一致；
不带开关时 `import-fleet.js --dry-run` 仍是 0 改动。CSV 是某个时间点的快照，
实时新出现的车号（如截图里的 678163）可能不在表里，可随时重跑导出逻辑补充。
