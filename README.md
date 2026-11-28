# 过站换乘优惠遇到离线补传的清分

本地资料使用合成业务编号和样例值。对接方服务以 HTTP 重放收件、查询和回执，可用于离线联调。
本仓库在对接方之外新增一套面向两家轨道运营方与乘客系统的 Node.js 业务服务（纯标准库，无第三方依赖）。

## 本地运行

使用 Node.js 22.23.4，依赖均为标准库。

- `npm test` 运行全部测试（对接方协议、领域规则、清分账本、端到端 HTTP，共 25 个用例）。
- `npm start` 启动对接方，默认地址 `http://127.0.0.1:4100`，可用 `PORT` 更改端口。
- `npm run start:service` 启动清分业务服务，默认 `http://127.0.0.1:4200`。
  环境变量：`PORT`（HTTP 端口）、`PARTNER_URL`（支付渠道对接方）、`DATA_DIR`（JSON 快照目录）、`FARE_FILE`（费率资料）。

`sim/partner.mjs` 读取 `fixtures/partner-http.json`，按各路径记录和顺序返回样例响应。对同一路径重复访问会依次读到下一条，最后一条会保留。请求结构按样例核对，业务标识和结果由样例回报给出。

`GET /health` 查看对接方是否可用。`GET /__simulation/requests` 查看发给对接方的请求。`POST /__simulation/reset` 清空近期请求和重放位置。

## 业务资料

- `fixtures/gates.json` 保存不同站点的扫码流水。
- `fixtures/fare.json` 保存运营方发布的费率和线路资格。
- `fixtures/clock-adjustments.json` 保存迟到的设备校时记录。

对接路径与回执字段见 `fixtures/partner-http.json`。

## 业务规则落地方式

### 行程识别（`src/domain/recognition.mjs`）

- **重发识别**：闸机批次内以 `(gate, seq)` 设备内序号去重，重发只累加 `resendCount`，不产生新流水。
- **支付标识关联**：网关给出的 `token/paymentRef` 贯穿两家运营方的全部流水，同一标识按业务日归集。
- **认可时间**：认可通行时间 = 设备原始时间 + 覆盖该流水的校时偏移；原始流水时间永不改写，随时可回查。
- **设备校时边界**：校时只对本设备、序号落在 `[firstSeq, lastSeq]` 的流水生效；带 `batchId` 时进一步限定同批次。
- **普通行程**：同一运营方按认可时间栈式配对完整进出站；单侧未配对列为 `PENDING_LEG` 待查，暂不收费。
- **联程**：须双方各有完整普通行程，出口与下一程入口站对、间隔（含端点）符合当日生效规则，按一次联程总价结算并按联程分成。
- **歧义不推测**：同一出口/入口存在多个窗口内候选时，连通分量内任何节点度 > 1 即整体判歧义，候选组全部 `WITHHELD`，优惠留客服；普通行程仍按普通票价暂结，账单行带原因码。客服裁决（`LINK`/`REJECT_LINK`）持久化，后续补传重算自动回放。

### 账单与清分（`src/domain/ledger.mjs`）

- 账单按 `paymentRef + 业务日` 一份，事实变化（补传、校时、更正、裁决）触发整组重算，**只追加新版本**。
- `PROVISIONAL` 暂结阶段不产生任何渠道/分成凭证；含单侧待查行时拒绝锁账，客服可显式 `force`。
- `LOCKED` 锁账生成不可变原始扣款（`CHARGE`）与原始分成（`SHARE`）凭证；分成账批 `closed` 后只读。
- **锁账前补传**：直接覆盖暂结版本并重判优惠与分成；**锁账后补传/更正**：原始凭证全部保留，按差额生成新凭证。
- 外部手机账单已扣金额按账单行摊配（单行封顶、余额顺延），锁账时内部只补未覆盖部分，避免重复收款。
- **净退款**：仅当重算后应收下降时产生，金额 = 应收下降额，并以“已收 − 已退 − 在途退款”封顶；已进入退款中的金额不能再退。
- **禁止再扣款**：重算后应收上升不向乘客扣回，生成 `RECHARGE_FORBIDDEN` 客服复核标记；运营方差额仍按当前核准结果做有符号调整（正补付/负回冲）。
- **优惠撤销**：在途旧退款先尝试渠道撤回；已 `PAID` 的不可撤回，转 `REFUND_ALREADY_PAID` 客服标记，绝不二次扣款。
- **渠道语义**：`POST /refunds` 的 `queued/202` 只代表已收件，退款状态机 `PLANNED -> REFUNDING -> PAID`，到账以 `GET /refunds/{ref}` 的 `paid` 回执为准；差额回执与支付回执各自延迟、独立同步。同 `claimId` 重发幂等。

### 查询视图

- 乘客视图（`GET /passengers/:ref/bills/:date`）：账单行与暂结原因、应收、实际已退、在途未到账金额、客服复核提示。
- 客服视图（`GET /cs/passengers/:ref/bills/:date`）：当前适用行程、原始流水与认可时间对照、不可变扣款/分成凭证、退款状态机历史、未到账笔数、运营方差额，以及历史版本结算金额差异原因。

## HTTP 接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/gate-batches` | 接收闸机批次（重发去重，自动重算） |
| POST | `/clock-adjustments` | 追加设备校时（序号区间内生效，自动重算） |
| POST | `/flows/confirm` | 确认原始流水（证据锁定，报文不变） |
| POST | `/external-charges` | 登记手机账单外部扣款 |
| POST | `/bills/:ref/:date/lock` | 锁账（可带 `shareBatchId`、`force`） |
| POST | `/bills/:ref/:date/adjudications` | 客服对联程歧义裁决 |
| POST | `/bills/:ref/:date/refunds/dispatch` | 发送到期退款（PLANNED → 渠道） |
| POST | `/refunds/:claimId/sync` | 同步渠道退款回执 |
| POST | `/bills/:ref/:date/discount-removed` | 优惠撤销时处理在途/已退退款 |
| POST | `/share-adjustments/:id/ack` | 登记运营方差额回执 |
| POST | `/share-batches/:id/close` | 分成账批关账（原分成只读） |
| GET | `/passengers/:ref/bills/:date` | 乘客账单视图 |
| GET | `/cs/passengers/:ref/bills/:date` | 客服查证视图 |
| GET | `/bills` | 全部账单 |

## 代码结构

```
src/
  domain/          纯领域逻辑（无 I/O）：金额、校时、费率、事件存储、识别、账本
  application/     编排服务：收件 -> 识别 -> 暂结/锁账 -> 退款/差额
  infrastructure/  支付渠道适配（HTTP/内存）、JSON 快照持久化
  interfaces/      HTTP 路由与错误映射
  main.mjs         装配入口
test/              node:test 用例（25 个）
sim/               支付渠道对接方模拟器（既有）
```

金额一律使用整数“分”，禁止浮点参与车资运算；联程分成之和在费率册加载时强校验等于联程总价。
