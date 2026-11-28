// JSON 快照持久化（原子写）。事件存储与账本各自独立快照，
// 费率册来自运营方发布资料，不进状态快照。

import { writeFile, readFile, mkdir, rename } from 'node:fs/promises'
import { dirname } from 'node:path'

export class PersistenceError extends Error {
  constructor(message, cause = null) {
    super(message)
    this.name = 'PersistenceError'
    this.code = 'PERSISTENCE_ERROR'
    this.cause = cause
  }
}

async function atomicWriteJson(file, data) {
  await mkdir(dirname(file), { recursive: true })
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    await writeFile(tmp, JSON.stringify(data, null, 2), 'utf8')
    await rename(tmp, file)
  } catch (error) {
    throw new PersistenceError(`写入快照失败: ${file}`, error)
  }
}

export class JsonSnapshotStore {
  constructor({ dir }) {
    if (!dir) throw new PersistenceError('缺少快照目录 dir')
    this.dir = dir.replace(/\/$/, '')
  }

  eventsPath() {
    return `${this.dir}/events.json`
  }

  ledgerPath() {
    return `${this.dir}/ledger.json`
  }

  async save(events, ledger) {
    await atomicWriteJson(this.eventsPath(), events.toSnapshot())
    await atomicWriteJson(this.ledgerPath(), ledger.toSnapshot())
  }

  async loadInto(EventStoreClass, LedgerClass) {
    const [eventsSnapshot, ledgerSnapshot] = await Promise.all([
      readFile(this.eventsPath(), 'utf8').then(JSON.parse).catch(optionalFile),
      readFile(this.ledgerPath(), 'utf8').then(JSON.parse).catch(optionalFile),
    ])
    return {
      events: EventStoreClass.fromSnapshot(eventsSnapshot),
      ledger: LedgerClass.fromSnapshot(ledgerSnapshot),
    }
  }
}

function optionalFile(error) {
  if (error?.code === 'ENOENT') return null
  throw error
}
