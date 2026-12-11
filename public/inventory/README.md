# 实时库存 · 另一售票端（随附演练页）

本目录是题目复现附件中的“另一售票端”，由座席台工程原样附带并增强了同源转发。

## 原始演练（与附件一致）

打开 `inventory/`。先点 R1-1 和 R1-2，再操作单座锁定、切楼和断线重连。
发送更新风暴会分批到达，共 512 条（每批 16 条、约 31ms 一批）。拖动座图可横移。

- `sales.js`：原始 Web Worker，消息契约为
  `{ id: "楼层/排号(1基)/座号(1基)", revision: 该座递增修订号, sold: boolean }`；
  `one` 在 rev=1 锁座后 65ms 补发一条 `revision:0, sold:false` 的迟到旧消息作为修订闸门诱饵。
- `app.js`：原始简图/选择/确认逻辑与 `window.inventoryState()` 探针保持不变。

## 与座席台联动（本交付新增）

- 每一批 Worker 消息都会通过 `BroadcastChannel('theatre-inventory-feed-v1')` 转发给
  同站打开的座席台（`/`，需点击“开启实时库存模式”，或直接打开 `/?mode=realtime`）。
- 座席台“重连补齐”会向本页发 `snapshot-request`，本页让 Worker 重发 `latest` 全量快照。
- 新增两个对照按钮，使用**同一批 512 数据**的两种到达形态：
  - `对照A 同排集中`：按楼层+排稳定分组，同排修订链连续到达；
  - `对照B 两层散布+旧消息`：保留两层交错的原始批次，并穿插重复消息与 revision=0 迟到旧修订。
  座席台的逐座严格修订闸门保证两轮最终座位状态完全相同。

可直接用仓库自带服务器验证：`npm run build && node tests/serve-dist.cjs 8765`，
然后打开 <http://127.0.0.1:8765/inventory/index.html> 与 <http://127.0.0.1:8765/?mode=realtime>。
