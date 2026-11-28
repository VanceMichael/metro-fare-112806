// 服务装配入口：加载运营方发布的费率资料、恢复快照、连接支付渠道对接方。
// 环境变量：
//   PORT            HTTP 端口，默认 4200
//   PARTNER_URL     支付渠道对接方地址，默认 http://127.0.0.1:4100
//   DATA_DIR        快照目录，默认 ./data
//   FARE_FILE       费率资料，默认 ./fixtures/fare.json

import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { MetroService } from './application/metro-service.mjs'
import { fareBookFromFixture } from './domain/fares.mjs'
import { EventStore } from './domain/events.mjs'
import { Ledger } from './domain/ledger.mjs'
import { HttpPartnerChannel } from './infrastructure/channel.mjs'
import { JsonSnapshotStore } from './infrastructure/persistence.mjs'
import { createHttpServer } from './interfaces/http-server.mjs'

export async function buildApp({
  fareFile = process.env.FARE_FILE ?? new URL('../fixtures/fare.json', import.meta.url),
  dataDir = process.env.DATA_DIR ?? new URL('../data/', import.meta.url),
  partnerUrl = process.env.PARTNER_URL ?? 'http://127.0.0.1:4100',
} = {}) {
  const fareFixture = JSON.parse(await readFile(fareFile, 'utf8'))
  const fareBook = fareBookFromFixture(fareFixture)
  const persistence = new JsonSnapshotStore({
    dir: dataDir instanceof URL ? dataDir.pathname : dataDir,
  })
  const { events, ledger } = await persistence.loadInto(EventStore, Ledger)
  const service = new MetroService({ fareBook, events, ledger, persistence })
  const channel = new HttpPartnerChannel({ baseUrl: partnerUrl })
  const server = createHttpServer({ service, channel })
  return { service, channel, server, persistence, fareBook }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const app = await buildApp()
  const port = Number(process.env.PORT ?? 4200)
  app.server.listen(port, '127.0.0.1', () => {
    console.log(`轨道联程清分服务监听 http://127.0.0.1:${app.server.address().port}`)
    console.log(`支付渠道对接方: ${process.env.PARTNER_URL ?? 'http://127.0.0.1:4100'}`)
  })
}
