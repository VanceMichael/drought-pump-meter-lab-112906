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
