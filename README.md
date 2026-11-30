# 临时供水接管期间的家庭表计与责任对账

本项目的资料台提供演练使用的合成记录。源记录按各提供方原样保留。

使用 Node.js 22，无 npm 第三方依赖。执行 `npm test` 检查记录结构和资料接口，执行 `npm start` 在本地启动资料台。
默认监听本机 8090 端口，可用环境变量 `PORT` 改端口。向根路径或 `/records` 发送 GET 可查可用资料名称，`/records/<名称>` 返回该类原始记录的 JSON 数组。

## 来源记录

- `data/houses.json`。户号由村登记，zone 是共同服务区。字段为 `id`, `zone`, `label`。
- `data/handover.json`。接管由双方出据，to 是拟接站，fromAt 按本地账期。字段为 `id`, `home`, `old`, `new`, `fromAt`, `approval`。`home` 引用 `houses` 的记录标识。
- `data/meters.json`。stand、编号和装表周期共同确定表，amount 为累计升。字段为 `id`, `home`, `station`, `number`, `cycle`, `at`, `amount`。`home` 引用 `houses` 的记录标识。
- `data/terms.json`。收费及站际约定，costPerUnit 为每百升的分数。字段为 `id`, `payer`, `payee`, `purpose`, `costPerUnit`, `scope`。
- `data/balance.json`。原缴费方的预缴和已支付凭据，transferable 表示可随接管移给接入方。字段为 `id`, `home`, `amount`, `station`, `kind`, `transferable`。`home` 引用 `houses` 的记录标识。
- `data/backup-deliveries.json`。两站代供时出站与入站分别计量，未确认的水路不能用于站际结算。字段为 `id`, `sender`, `receiver`, `zone`, `from`, `until`, `liters`, `kind`。

`id` 是资料台记录标识。业务系统的编号和回执序号按各来源声明的范围解释。

## 账单与归属

`npm run billing` 启动账单接口（默认本机 8091 端口，`PORT` 可改）。核心计算在 `tools/ledger.mjs`，是纯函数：同一批来源记录永远算出同一份账，接管员、抄表端和付款核对可以并行工作，每段归属和每笔差额都带来源记录标识。

- `GET /homes`（或 `/`）返回户号列表。
- `GET /homes/<户号>` 返回该户对账：当前可用水责任方、分段归属与账单、能付的款、已预付去向、已付凭据、待确认补扣/可退、对不上还在查的记录、需要哪方补资料。
- `GET /reconciliation` 返回站际代供应收与待查水路。

归属与结算规则：

- 表由站点、编号和装表周期共同确定；同号在不同站或不同周期是不同的表。
- 接管 `approval` 为 `both` 才生效，责任方按 `fromAt` 切换；欠确认时不把全期归给最后一次上报方。
- 每段用量需要该站表在边界上的确切读数（户表或临时水罐换装单）；缺边界的段先不成单，其他能确定归属的户和台区不需要一起等。
- 同表读数倒退且没有换表或报修记载时转人工，该段不成单。
- 家庭按实际服务方的家庭单价（每百升的分数）乘实际升数，四舍五入到分；同一用量不同时进入两边。
- 代供时段家庭仍按服务合同缴一笔；站际按双方确认的换装单（出站与入站一致部分）以代供单价另记应收，出入站差量和未确认水路列入待查，不把家庭没耗用的部分凑给站际对账。
- `kind=credit` 的预缴可抵扣，`transferable` 的可随接管跨站转移；`kind=payment` 是已付凭据，保留可核。正式账已付后再补来表底，差异生成待确认的补扣或可退，不改原付款。
