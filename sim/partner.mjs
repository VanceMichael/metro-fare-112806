import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

const contractUrl = new URL('../fixtures/partner-http.json', import.meta.url)

export async function loadPartnerContract(file = contractUrl) {
  return JSON.parse(await readFile(file, 'utf8'))
}

function respond(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readJson(req) {
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 64 * 1024) return undefined
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

function hasShape(value, example) {
  if (example === null) return value === null
  if (Array.isArray(example)) {
    return Array.isArray(value) && value.length > 0 &&
      value.every(item => hasShape(item, example[0]))
  }
  if (typeof example === 'object') {
    return value !== null && typeof value === 'object' && !Array.isArray(value) &&
      Object.entries(example).every(([key, field]) =>
        Object.hasOwn(value, key) && hasShape(value[key], field))
  }
  return typeof value === typeof example
}

export function createPartner(contract) {
  const offsets = new Map()
  const requests = []
  return createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname
    if (req.method === 'GET' && path === '/health') {
      return respond(res, 200, { ok: true })
    }
    if (req.method === 'GET' && path === '/__simulation/requests') {
      return respond(res, 200, { requests })
    }
    if (req.method === 'POST' && path === '/__simulation/reset') {
      offsets.clear()
      requests.length = 0
      return respond(res, 200, { reset: true })
    }
    const key = req.method + ' ' + path
    const route = contract.routes.find(item => item.method + ' ' + item.path === key)
    if (!route) return respond(res, 404, { error: '未知的联调接口' })
    const body = route.request === null ? null : await readJson(req)
    if (route.request !== null && !hasShape(body, route.request)) {
      return respond(res, 422, { error: '请求格式与联调接口不符' })
    }
    requests.push({ method: req.method, path, body })
    const index = offsets.get(key) ?? 0
    const [status, response] = route.responses[Math.min(index, route.responses.length - 1)]
    offsets.set(key, index + 1)
    return respond(res, status, response)
  })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const contract = await loadPartnerContract()
  const port = Number(process.env.PORT ?? 4100)
  const server = createPartner(contract)
  server.listen(port, '127.0.0.1', () => {
    console.log('联调服务监听 http://127.0.0.1:' + server.address().port)
  })
}
