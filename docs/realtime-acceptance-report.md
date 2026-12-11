# 实时库存模式 Playwright 验收记录

- 时间：2026-12-11T06:59:08.811Z
- 环境：v22.14.0 / Playwright 1.65.1，视口 768×640，CPU 降速 4×
- 交付地址：http://127.0.0.1:42111
- 预算：拖动有效刷新 p95 ≤ 180ms；库存上屏 ≤ 450ms；切楼可选 ≤ 450ms；风暴 512 条
- 结论：**全部通过**（48/48）

## P1 单笔关键变化与整组冲突门控

- 关键锁定（0/1/1 → 本台 0:0:0）：上屏等待 **31ms**（预算 450）；门控阻止整组并点名等待 37ms；样式类 `seat selected focused inv-locked inv-conflict`
- 旧消息/重复：迟到 rev=0 拒绝 1 条、重复 rev=1 拒绝 1 条；座仍 locked、revision=1
- 新修订释放上屏 21ms；放行时草选 3 键仍在、自动确认次数=0（须售票员再点）
- 售票员再次确认：点击→存储 91ms（轮询落库 1ms）；跨层同号 1:0:0 棕标=true，返回后 0:0:0 棕标=true
- 选座阶段切楼等待：P1 选座中 楼下->楼上=182ms，P1 选座中 楼上->楼下=186ms

## P2 512 条更新风暴（含并发拖动/切楼）

### 风暴 + 40 步拖动

| 指标 | 值 | 预算 |
| --- | --- | --- |
| 风暴接收 | 512/512 条采纳，33 批，442 个不同座位，耗时 1176ms | 512 |
| 拖动刷新次数 / 派发节奏 | 40 / 精确派发耗时 1572ms / 40 步 | — |
| 拖动刷新间隔 p50 / **p95** / max | 30.0 / **52.3** / 82.2ms（in-page 精确派发） | p95 ≤ 180ms |
| 库存上屏等待 p50 / p95 / max | 7.2 / 9.6 / **10.7ms** | ≤ 450ms |

### 集中批次呈现等待与改动座位数

- 有上屏等待记录的批次 32；批次呈现等待 min/中位/p95/max = 5.4ms/6.9ms/9.6ms/**10.7ms**
- 每批状态翻转座位数：`16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 14, 11, 10, 11, 11, 0`；累计翻转 489 座次

### 风暴中切楼等待

| 跳转 | 等待 | 可选 | 挂载座位 | 屏上锁定 | 预算 |
| --- | --- | --- | --- | --- | --- |
| P2 风暴中 楼下->楼上 | 253ms | true | 640 | 147 | ≤ 450ms |
| P2 风暴中 楼上->楼下 | 114ms | true | 640 | 147 | ≤ 450ms |

- 风暴中 16 步短拖动 p95=52.9ms / max=52.9ms（预算 180）
- 显式 450ms 探针：关键变化上屏 20ms（ok=true）

## P3 同一批 512 数据的两种到达形态对照

- 规划：canonical 512 条 / 442 座；A 同排集中 26 组；B 散布 40 批（含 24 条重复/旧修订诱饵）
- 最终状态一致性：两轮顺序无关相等=true；与 Node 独立闸门期望一致=true（A 442 键 / B 442 键）
- 受控同座上屏计数（目标座 0/2/1，两次修订）：同排集中轮实际到画面 **1** 次（合并），两层散布+旧消息轮 **2** 次（逐次上屏）；两轮最终状态相等=true；散布轮有 24 个座位计数≥2

| 轮次 | 采纳/重复拒/旧拒 | 拖动 p95/max | 上屏 p95/max | 切楼等待(去/回) | 并发轮多次上屏座位 | 失效座确认拒绝 |
| --- | --- | --- | --- | --- | --- | --- |
| P3-A 同排集中 | 512/0/0 | 49.1/74.8ms | 10.5/15.3ms | 94/83ms | 0 座计数≥2 | 1 次入库清洁 |
| P3-B 两层散布+旧消息 | 512/8/16 | 68.8/88.2ms | 10.4/26.1ms | 148/132ms | 1 座计数≥2 | 1 次入库清洁 |

- 受控同座 6 次交替修订探针：实际到画面 6/6 次，终态 locked=false

## P4 断线、重连补齐与无过期预留

- 断线：connected=false，gate=blocked，提示“断线待核：草选已保留，确认已暂停；重连补齐后按现行库存重新校验整组。”，草选=0:0:10,0:0:11
- 断线期投递：缓存未入账=true；暂停态确认拒绝 1 次；存储含 0:0:10=false
- 重连补齐：queued 锁生效=true，gate=blocked，冲突键=0:0:10；累计重复拒 8、旧修订拒 16
- 新修订释放上屏 23ms 后售票员确认，两键入库=true（0:0:0,0:0:1,1:0:0,0:0:10,0:0:11）

## P5 随附 /inventory/ 另一售票端真实联动

- 单座锁定跨端：台账本 {"revision":1,"locked":true}，DOM data-inv=locked，旧诱饵累计拒绝 1；售票端转发 2 批
- 512 风暴跨端：台采纳 512、账本与 Node 期望一致=true；售票端完成=1、转发 35 批
- 跨端风暴中拖动 p95=**72.4ms** / max=77.2ms（预算 180）；上屏 p95=8.5 / max=8.5ms
- 售票端自身断线/重连：转发未中断（台侧 0:0:0 revision=2），售票端 connected=true

## P6 关闭实时模式

- enabled=false，控件收起=true，经典确认写库=true

## 检查项

| 结果 | 检查 | 细节 |
| --- | --- | --- |
| ✅ | P0 URL ?mode=realtime 自动开启实时库存模式且控件齐全 | {"enabled":true,"connText":"库存链路在线","togglePressed":"true","hasStorm":true,"hasRow":true,"hasScatter":true,"mapRect":{"top":235,"h":414},"docHeight":795} |
| ✅ | P0 冷开无页面脚本错误 |  |
| ✅ | P1 实时模式切楼保留跨层草选（0:0:0、0:0:1 与另一层同号 1:0:0 均在） | selection=0:0:0,0:0:1,1:0:0；切楼等待 182/186ms |
| ✅ | P1 选座阶段两次切楼 ≤450ms | 182ms / 186ms |
| ✅ | P1 关键锁定 450ms 内上屏（data-inv=locked + inv-locked 样式） | paintWait=31ms ok=true cls=seat selected focused inv-locked inv-conflict |
| ✅ | P1 选中组内 0:0:0 被锁 → 整组确认被阻止并点名冲突座位（楼下 第1排 第1号） | gateMs=37 text="冲突座位：楼下 第1排 第1号。已暂时阻止整组确认；该座重新可售后仍需售票员再次点击“确认预留”，另一层同号座保留无需重选。" |
| ✅ | P1 冲突态确认按钮禁用且确认入口被拒绝（计数+1、错误消息点名、三键均未入库） | disabled=true rejected=1 msg="选中组内 1 席被网络锁定：楼下 第1排 第1号。整组确认已阻止，冲突解除后仍需售票员再次点击确认。" storage= |
| ✅ | P1 重复消息与迟到旧修订被闸门丢弃，已停卖座不被恢复 | {"staleRejected":1,"dupRejected":1,"revision":1,"locked":true} |
| ✅ | P1 旧消息冲击后再次确认仍被拒绝（累计拒绝 2 次，无过期预留） | rejectedConfirms=2 |
| ✅ | P1 新修订使冲突座重新可售且 450ms 内上屏、门控放行（按钮恢复可用但不自动确认） | paint=21ms gate=ok disabled=false |
| ✅ | P1 重新可售后草选三键仍在且系统未自动确认（须售票员再次点击） | selection=0:0:0,0:0:1,1:0:0 confirmedGroups=0 |
| ✅ | P1 售票员再次确认后三键写入 localStorage，楼下/楼上同号座各自变棕（无串层） | storage=true wait=1ms keyClickWait=91ms balSold=true groundSold=true |
| ✅ | P2 512 风暴完整接收（32 批+结束信号，512 条全部采纳，442 个不同座位） | batches=33 accepted=512 distinct=442 duration=1176ms |
| ✅ | P2 风暴中拖动有效位置刷新 p95 ≤ 180ms（40步/25ms 精确派发，4x CPU） | p95=52.3 p50=30.0 max=82.2 刷新数=40 派发耗时=1572ms |
| ✅ | P2 风暴中拖动结束后 transform 已写入 | matrix(1, 0, 0, 1, -520, 0) |
| ✅ | P2 风暴期间库存上屏等待 ≤ 450ms（页内 apply→layout 实测 max） | p50=7.2 p95=9.6 max=10.7ms |
| ✅ | P2 集中批次呈现等待有记录且最大 ≤450ms | {"batchesWithPaintWait":32,"paintWaitMin":5.399999998509884,"paintWaitMedian":6.899999998509884,"paintWaitP95":9.600000001490116,"paintWaitMax":10.700000002980232,"changedSeatsPerBatch":[16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,16,14,11,10,11,11,0],"totalChangedSeatFlips":489} |
| ✅ | P2 风暴中切楼（去/回）目标可选 ≤450ms（页内精确计量） | 去楼上 253ms ok=true（屏上锁 147/挂载 640）；回楼下 114ms ok=true（锁 147/挂载 640） |
| ✅ | P2 风暴中短拖动 p95 ≤ 180ms（精确派发） | p95=52.9 max=52.9 n=15 |
| ✅ | P2 最新状态到达后 450ms 内可在画面确认（显式探针） | wait=20ms state=locked |
| ✅ | P3 对照规划来自同一批 512 数据（A 26 个同排组；B 40 批含 24 条诱饵） | {"canonical":512,"distinctSeats":442,"rowGroups":26,"scatterBatches":40,"injectedBaits":24} |
| ✅ | P3-A 同排集中轮：最终账本=纯函数期望 | accepted=512 dup=0 stale=0 p95=10.5 max=15.3 |
| ✅ | P3-A 拖动 p95 ≤ 180 | p95=49.1 max=74.8 n=29 |
| ✅ | P3-A 库存上屏 p95/max ≤ 450 | p95=10.5 max=15.3 |
| ✅ | P3-A 切楼（去/回）≤450ms（页内精确） | 94/83ms |
| ✅ | P3-A 对失效锁定座的确认被拒绝（按钮禁用 + 处理器拦截）且无过期预留 | {"key":"0:1:0","btnDisabled":true,"rejectedAfter":1,"msg":"选中组内 1 席被网络锁定：楼下 第2排 第1号。整组确认已阻止，冲突解除后仍需售票员再次点击确认。","conflictKeys":"0:1:0","storageClean":true,"rejectedIncrement":1} |
| ✅ | P3-A 并发轮中同一批数据已有座位实际二次上屏被记录（top 计数） | [["0:1:0",1],["0:1:1",1],["0:1:2",1],["0:1:3",1],["0:1:4",1]] |
| ✅ | P3-B 散布+旧消息轮：最终账本=纯函数期望（诱饵全拒） | accepted=512 dup=8 stale=16 |
| ✅ | P3-B 拖动 p95 ≤ 180 | p95=68.8 max=88.2 n=30 |
| ✅ | P3-B 库存上屏 p95/max ≤ 450 | p95=10.4 max=26.1 |
| ✅ | P3-B 切楼（去/回）≤450ms（页内精确） | 148/132ms |
| ✅ | P3-B 对失效锁定座的确认被拒绝（按钮禁用 + 处理器拦截）且无过期预留 | {"key":"0:1:0","btnDisabled":true,"rejectedAfter":1,"msg":"选中组内 1 席被网络锁定：楼下 第2排 第1号。整组确认已阻止，冲突解除后仍需售票员再次点击确认。","conflictKeys":"0:1:0","storageClean":true,"rejectedIncrement":1} |
| ✅ | P3-B 并发轮中散布到达使若干座位两次状态均实际到画面（计数≥2） | [["0:13:16",2],["0:1:0",1],["0:1:2",1],["0:1:4",1],["0:1:6",1]] |
| ✅ | P3 受控对照：目标座 0/2/1 集中到达实际到画面 1 次、散布到达 2 次，且两轮最终状态相同 | {"rowTargetPaints":1,"scatterTargetPaints":2,"rowMultiSeats":0,"scatterMultiSeats":24,"finalEqual":true} |
| ✅ | P3 两轮最终座位状态相同（顺序无关）且等于 Node 独立推演的 512 闸门结果 | {"sameFinal":true,"matchesNodeCanonical":true,"aKeys":442,"bKeys":442} |
| ✅ | P3 同一座 6 次交替修订全部实际更新到画面（计数=6） | {"screenPaintsDelta":6,"finalLocked":false} |
| ✅ | P4 断线后草选保留、确认暂停（gate=blocked、提示断线待核） | {"connected":false,"connText":"断线 · 确认暂停","gate":"blocked","conflictText":"断线待核：草选已保留，确认已暂停；重连补齐后按现行库存重新校验整组。","selection":["0:0:10","0:0:11"]} |
| ✅ | P4 断线期消息入缓存不改账本；暂停态确认被拒绝且不入库 | {"fedAccepted":0,"notAppliedWhileDown":true,"rejectedAfterConfirm":1,"msg":"已点选 楼下 第1排第12号（0:0:11），可继续点选同段相邻座位组成连座。"} |
| ✅ | P4 重连冲刷补齐后按现行库存重验：0:0:10 锁定且整组仍被阻止并点名 | {"connected":true,"lockedQueuedSeat":true,"gate":"blocked","conflictKeys":"0:0:10","stale":16,"duplicate":8} |
| ✅ | P4 重连后冲突未解除前确认仍被拒绝（处理器计数+1，无过期预留） | rejectDelta=1 storage=0:0:0,0:0:1,1:0:0 |
| ✅ | P4 冲突以更新修订解除后，售票员确认才写入两键（断线/旧锁均未产生预留） | releasePaint=23ms storageOk=true |
| ✅ | P5 另一售票端“单座锁定”经 BroadcastChannel 联动到座席台（rev1 锁定；其 rev0 诱饵被拒） | {"relayOne":{"state":{"revision":1,"locked":true},"stale":1,"inv":"locked"},"companion":{"relayedBatches":2,"relayedMessages":2}} |
| ✅ | P5 另一售票端 512 风暴经通道到达座席台且账本与独立期望一致（512 采纳） | accepted=512 match=true relayedBatches=35 companionCompleted=1 |
| ✅ | P5 真实跨端风暴期间座席台拖动 p95 ≤ 180（精确派发） | p95=72.4 max=77.2 n=36 |
| ✅ | P5 跨端风暴库存上屏 max ≤ 450 | p95=8.5 max=8.5 |
| ✅ | P5 售票端自身断线不中断向座席台转发；重连快照通道正常 | {"relayDuringCompDown":{"revision":2,"locked":false,"stale":0},"compConnected":true,"compRelayed":37} |
| ✅ | P6 关闭实时模式后回到经典本地预留（#rt-controls 收起、普通确认写库） | {"enabled":false,"barVisible":false,"storedOk":true} |
| ✅ | 全程座席台/售票端无 console error / pageerror |  |
