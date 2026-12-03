# 车队数据验收报告 · 2026-11-11

## 一、结论

| 项 | 数值 |
|---|---|
| 体检断言 | 15 类，**ERROR = 0** |
| 内联记录 | 5301 条（公交 3301 / 电车 567 / 聚合 1433） |
| 来源构成 | zone01 权威档案 3933 · transphoto 电车 575 · busphoto 照片库 793 |
| 车牌交叉反查 | 4482 条（84.6% 能在 zone01 原始页找到归属），**0 冲突** |
| 车号一致性比对 | 3933 条（记录的车号必须属于该车档案），**0 不符** |
| 已过期仍在库 | 0 |
| 车型为空 | 0 |

起点是 6697 条 / ERROR 1538，现在是 5301 条 / ERROR 0。
其中 156 台 2025-2026 年交付的新车是第二轮补录进来的（见第六节）。

## 二、五层闸门（本次新建第 1、3、4 层）

| 层 | 管什么 | 实现 |
|---|---|---|
| 1 源头准入 | 只收「能拿到车号」的实时源 | `build-web.js` BLOCKED_DID |
| 2 选取闸门 | 编号全等 / 运营商 / 车辆方式 / 退役 | `zone01-fleet.js` pickHit |
| 3 合并闸门 | 回落旧库时校验来源归属 | `build-web.js` isBlockedSource |
| 4 入库体检 | 15 类断言 + 车牌反查 zone01 原始页 | `verify-fleet.js` |
| 5 留痕回滚 | 隔离清单 / 备份 / 审计报告 | `_quarantine.json` 等 |

## 三、本次改了什么

1. **日期解析支持三档**（`mm.yyyy` 11261 处、纯年份 2678 处此前被丢弃）
   → 退役判定与「取最新」恢复可信
2. **运营商闸门提到车牌校验之前**
   → 号段回收给新车时不再被旧车牌带偏
3. **按运营商分组取 `from` 最新**，而非对全体候选过滤 `to`
   → 老车漏填结束日期时不再冒充在役、顶掉新车
4. **来源准入**：剔除 `did=1903`（busphoto 布鲁塞尔页）1687 条
   → STIB 的 VehiclePositions 无车号，其车辆永远无法与档案对上，进库只污染车号索引
5. **车型归一接入重建**，避免 MAN/Flexity 出现两种写法
6. **隔离清单机制**：明确错误的号不进库，逐条留痕，可单独释放

## 四、处置明细

| 处置 | 条数 | 依据 |
|---|---|---|
| 来源剔除 | 1687 | did=1903 布鲁塞尔页（STIB 无车号） |
| 体检隔离 | 49 | 车牌不属于本号 / 对应遗产车 / 车主为空 |
| 重建失效剔除 | 632 | 已退役或重放取不到 |
| 新增命中 | 81 | 日期修复后正确识别出在役车 |
| 字段修正 | 28 | 车牌、起止日期 |

## 五、典型纠错

| 车号 | 修正前 | 修正后 | 错因 |
|---|---|---|---|
| 3734 | Van Hool A320 / CGQ-741 | **BYD B12.b / B12E3 / 2026** | CGQ-741 是瓦隆 TEC Hainaut 的车，busphoto 错挂；zone01 档案显示该号 2017 年退役后于 2026 年回收给 BYD |
| 6301 | （被 TEC Irisbus 污染） | SIEMENS MGT6-2（根特 PCC 电车） | 同号撞上 TEC Brabant Wallon 的车 |
| 2968 | Van Hool A500 / 1993 | IVECO E-Way / 2025 | 「取最新」失效，取到 32 年前的车 |
| 109214 | SL202 / 1999 | Jonckheere / 1970 已剔除 | 老车漏填结束日期冒充在役 |

## 六、必须知道的遗留缺口

### 1. 2025 年后交付的新车：已补录 156 台（本轮完成）

第一轮只发现 77 台，第二轮按「2025 年以后投入且当前在役」的全口径重扫，实际缺口 **156 台**：

| 车型 | 台数 | 备注 |
|---|---|---|
| BYD B12 / BYD eBus | 77 | 含 3408、3311、3315、3437 等**号被回收**的老号 |
| IVECO E-Way 18 / E-Way | 32 | 2025-07 起交付，含 18m 铰接 |
| MB eCitaro | 14 | |
| VDL Citea 3 LF-181 | 13 | |
| MB Citaro 2 系列（含 LE / LE Ü / LE H） | 10 | |
| 其余（MAN NLC 12E、MAN LC A21、Van Hool、Jonckheere、IVECO Crossway LE E） | 10 | 多为承包商的替换车 |

归属：De Lijn 本部 139 台 · Voyages François Lenoir 7 · Staca 6 · Bus De Polder 2 · Geenens 2。
全部走 `tools/fetch-add.js` → 与主抓取同一套四道闸门（编号全等 / 运营商 / 退役 / 取最新），
命中 156 台、拒收 0 台，再经 `merge-fleet-add.js` 归一车型与简称后入库。

补录后仍空白的只有 `6342-6350`、`6377-6399`（transphoto 根特系统页也无收录），非抓取遗漏。

### 2. 729 条无第二来源交叉验证

`busphoto` 回落且有车牌但 zone01 查不到对应档案的记录。它们的车型/车牌只有单一来源，无法证伪。当前**保留但不加错误标记**，建议抽查或后续补抓。

### 3. WARN 1341 条（不阻塞，逐类已归档）

- 简称缺失 221（多为 CGTA 双轴电车等老车，简称表未覆盖）
- 车主待确认（疑似 De Lijn 承包商，白名单未收录，如 Van Rompaye / Cars Lux / De Meibloem）
- 起始日期缺失（照片站不提供服役年份）
- 旧式牌照（`001.P.6` 类，1990 年代号段）

## 七、独立抽样核对

`verify-fleet.js` 用的是 `parseResults`，与抓取器同一套代码——解析器若有系统性偏差，校验会跟着一起错。所以另做了 `sample-check.js`：不调用任何解析函数，直接在原始 HTML 里用最朴素的正则取号/牌/车主，与内联数据比对。

抽 **200 条：198 条直接对上，2 条跳过（该车在新车补录页里没有独立查询页），0 条不符**。

这一轮修掉了抽样脚本自身的一个缺陷：一张明细表里可能排着好几段历史（换号、转手、跨国转入），
脚本原先整表只当一段取，只能看到最老那段，于是把「13 号档案里挂着 550713」「656072 前身是匈牙利
ArrivaBus 的车」这类正常情况误报成不符。改为按 `<span class="dates">` 逐段拆分后，假不符全部消失。

判据本身也说明了一件事：只要库里这组 (车号, 车牌, 车主) 能在该车档案的任一段里找到出处，就不是编造数据；
`G1` 车号比对（3930 条）再保证「当前段的号确实属于这台车」。

## 八、如何复跑

```bash
node tools/build-web.js --dump-fleet   # 构建并导出内联数据
node tools/verify-fleet.js             # 全量体检，ERROR>0 退出码 1
node tools/sample-check.js 200         # 独立抽样核对（绕开解析器）
node tools/rebuild-zone01.js --dry     # 只看重建差异，不写文件
node tools/audit-record.js             # 重放选取逻辑，对比现有库

# 补录新车：先扫缺口，再抓，再合并
node tools/gap-scan.js               # 扫出「2025 年后在役但库里没有」的车号 → data/_gap-new.json
node tools/fetch-add.js --in=data/_gap-new.json
node tools/merge-fleet-add.js --in=data/zone01-add.json --dry-run
```

体检不过（退出码 1）就不允许打包——这一条建议写进发布流程。

## 九、文件清单

- `tools/verify-fleet.js` 体检 15 类断言（新建）
- `tools/sample-check.js` 独立抽样核对（新建）
- `tools/fetch-add.js` 补抓新车，复用主抓取四道闸门（新建）
- `tools/rebuild-zone01.js` 离线重建（新建）
- `tools/audit-record.js` 选取逻辑重放审计（新建）
- `data/_gap-new.json` 本轮缺口清单，156 台
- `data/zone01-add.json` 补抓结果，156 条，全部命中
- `data/_fetch-add-report.json` 补抓报告（命中/未命中/拒因）
- `data/_quarantine.json` 隔离清单，50 条（含本轮释放 3479/5234 两条，留 history），可逐条释放
- `data/_rebuild-report-2026-11-11.json` 重建明细
- `data/zone01-fleet.before-add-20261111-1326.json` 补录前备份
- `data/zone01-fleet.backup-2026-11-11-before-rebuild.json` 重建前备份
- `tools/zone01-fleet.js.bak-2026-11-11` 解析逻辑改动前备份

## 十、车型名与简称优化（人工，同日）

机制：`data/_model-review.csv`（436 行组合表，靠「序号」与基准快照对齐，排序不影响）
→ `tools/apply-model-review.js` → `data/model-override.json`（**254 条规则**）
→ 构建时最后一道应用，优先级压过 zone01 原名、transphoto 原名、busphoto 旧库名与 `normModel` 自动归一。

效果：覆盖 **4137 台**，底盘写法从 3575 种收敛到 **319 种**；
按「同车型 + 同底盘唯一简称」判据，冲突 **0 组**（体检 C1–C4 全过）。

收尾统一的三组简称 + 一组厂商前缀：

| 组合 | 改前 | 改后 | 台数 |
|---|---|---|---|
| Jonckheere Transit 2000 / B7RLE | `B7R` 158 · `B7RLE` 1（550764） | 全部 `B7R` | 159 |
| MAN EL202 | `EL202` 2 · `EL2` 1（440738） | 全部 `EL2` | 3 |
| MB eCitaro G | `eC` 45 · `eC G` 2（651070/651073） | 全部 `eC` | 47 |
| 车型名 `O305` / `O305G` | 无厂商前缀 | `MB O305` / `MB O305G`，简称均 `O305` | 3 + 2 |

注：`Jonckheere TransCity`（车身厂）简称按底盘走（`O305` 6 · `B10R` 4 · `DKL` 1），不在本次统一范围。
单机 `MB eCitaro` 与铰接 `MB eCitaro G` 共用简称 `eC`，靠车型名区分。
