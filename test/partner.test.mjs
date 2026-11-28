import assert from 'node:assert/strict'
import { once } from 'node:events'
import { test } from 'node:test'
import { createPartner, loadPartnerContract } from '../sim/partner.mjs'

test('本地对接方按独立路径重放实际接口响应', async t => {
  const contract = await loadPartnerContract()
  const routes = contract.routes
  assert.ok(routes.length > 0)
  assert.equal(new Set(routes.map(route => route.method + route.path)).size, routes.length)
  const server = createPartner(contract)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => new Promise(resolve => server.close(resolve)))
  const base = 'http://127.0.0.1:' + server.address().port
  const ready = await fetch(base + '/health')
  assert.equal(ready.status, 200)
  assert.deepEqual(await ready.json(), { ok: true })
  const calls = []

  for (const route of routes) {
    assert.ok(route.responses.length > 0)
    const options = route.request === null ? { method: route.method } : {
      method: route.method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(route.request),
    }
    if (route.request !== null) {
      const invalid = await fetch(base + route.path, { ...options, body: '{}' })
      assert.equal(invalid.status, 422)
    }
    for (const [status, content] of route.responses) {
      const result = await fetch(base + route.path, options)
      assert.equal(result.status, status, route.path)
      assert.deepEqual(await result.json(), content, route.path)
      calls.push({ method: route.method, path: route.path, body: route.request })
    }
  }
  const observed = await fetch(base + '/__simulation/requests')
  assert.deepEqual((await observed.json()).requests, calls)
  const reset = await fetch(base + '/__simulation/reset', { method: 'POST' })
  assert.equal(reset.status, 200)
  const afterReset = await fetch(base + '/__simulation/requests')
  assert.deepEqual((await afterReset.json()).requests, [])
})
