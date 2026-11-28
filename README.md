# 过站换乘优惠遇到离线补传的清分

本地资料使用合成业务编号和样例值。对接方服务以 HTTP 重放收件、查询和回执，可用于离线联调。

## 本地运行

使用 Node.js 22.23.4，依赖均为标准库。`npm test` 运行对接方的协议测试。`npm start` 启动对接方，默认地址是 `http://127.0.0.1:4100`，可用 `PORT` 更改端口。

`sim/partner.mjs` 读取 `fixtures/partner-http.json`，按各路径记录和顺序返回样例响应。对同一路径重复访问会依次读到下一条，最后一条会保留。请求结构按样例核对，业务标识和结果由样例回报给出。

`GET /health` 查看对接方是否可用。`GET /__simulation/requests` 查看发给对接方的请求。`POST /__simulation/reset` 清空近期请求和重放位置。

## 业务资料

- `fixtures/gates.json` 保存不同站点的扫码流水。
- `fixtures/fare.json` 保存运营方发布的费率和线路资格。
- `fixtures/clock-adjustments.json` 保存迟到的设备校时记录。

对接路径与回执字段见 `fixtures/partner-http.json`。
