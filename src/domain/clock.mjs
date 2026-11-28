// 设备校时领域规则：
// 1. 校时记录只能修正本设备、且序号落在 [firstSeq, lastSeq] 内的流水；
// 2. 认可时间 = 设备原始时间 + 所有覆盖该流水的校时偏移；
// 3. 原始流水时间永不改写，认可时间是可重算的派生视图。

export class ClockError extends Error {
  constructor(message, code = 'CLOCK_INVALID') {
    super(message)
    this.name = 'ClockError'
    this.code = code
  }
}

export function parseInstant(iso) {
  const ms = Date.parse(iso)
  if (Number.isNaN(ms)) throw new ClockError(`无法解析时间: ${iso}`)
  return ms
}

export function correctionCovers(correction, gate, seq) {
  return correction.gate === gate &&
    seq >= correction.firstSeq &&
    seq <= correction.lastSeq
}

export function coveringCorrections(corrections, flow) {
  return corrections
    .filter(item => correctionCovers(item, flow.gate, flow.seq))
    .sort((a, b) => a.receivedAtMs - b.receivedAtMs || a.id.localeCompare(b.id))
}

/** 认可通行时间（epoch 毫秒）。 */
export function accreditedAtMs(flow, corrections) {
  const rawMs = parseInstant(flow.rawAt)
  const offsetMs = coveringCorrections(corrections, flow)
    .reduce((acc, item) => acc + item.offsetSec * 1000, 0)
  return rawMs + offsetMs
}

/** 换乘间隔秒数；入口早于出口时返回 null（不构成换乘）。 */
export function transferGapSec(exitMs, entranceMs) {
  const gapMs = entranceMs - exitMs
  if (gapMs < 0) return null
  return Math.round(gapMs / 1000)
}

/** 窗口含端点：间隔等于 maxMinutes 仍算落在窗口内。 */
export function withinTransferWindow(gapSec, maxMinutes) {
  return gapSec !== null && gapSec >= 0 && gapSec <= maxMinutes * 60
}

/** 按业务时区取日历日期（YYYY-MM-DD），用于选择当日生效费率。 */
export function businessDate(epochMs, timeZone) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(epochMs))
}
