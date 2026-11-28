// 费率册：普通站对票价、联程票价与换乘窗口均按“乘车当日生效”选取。
// 合成资料里费率是全局单版（since 起生效），这里保留按日期换版的能力。

import { fen, nonNegativeFen, sumFen } from './money.mjs'

export class FareError extends Error {
  constructor(message, code = 'FARE_INVALID') {
    super(message)
    this.name = 'FareError'
    this.code = code
  }
}

/**
 * @typedef {Object} SingleRule
 * @property {string} [from] 不填表示该运营方任意站对
 * @property {string} [to]
 * @property {string} [fromStation] / [toStation] 别名
 * @property {string} effectiveFrom YYYY-MM-DD
 * @property {string} [effectiveTo] 含端点
 * @property {number} fen
 *
 * @typedef {Object} LinkedRule
 * @property {string} [exit] 不填表示任意站
 * @property {string} [entrance]
 * @property {number} maxMinutes 含端点
 * @property {string} effectiveFrom
 * @property {string} [effectiveTo]
 * @property {number} fen 联程一次结算总价
 * @property {Record<string, number>} shareFen 各运营方分成，之和必须等于 fen
 */

export class FareBook {
  constructor({ single = [], linked = [], gateOwner = {}, tz = 'Asia/Shanghai' } = {}) {
    this.single = single.map(rule => ({
      from: rule.from ?? rule.fromStation ?? null,
      to: rule.to ?? rule.toStation ?? null,
      operator: rule.operator ?? null,
      effectiveFrom: rule.effectiveFrom ?? '0000-01-01',
      effectiveTo: rule.effectiveTo ?? '9999-12-31',
      fen: nonNegativeFen(rule.fen),
    }))
    this.linked = linked.map(rule => {
      const share = Object.fromEntries(
        Object.entries(rule.shareFen).map(([op, value]) => [op, nonNegativeFen(value)]),
      )
      const total = sumFen(Object.values(share))
      if (total !== fen(rule.fen)) {
        throw new FareError(
          `联程分成之和 ${total} 不等于联程票价 ${rule.fen}（${rule.exit}->${rule.entrance}）`,
          'FARE_SHARE_MISMATCH',
        )
      }
      return {
        exit: rule.exit ?? null,
        entrance: rule.entrance ?? null,
        maxMinutes: rule.maxMinutes,
        effectiveFrom: rule.effectiveFrom ?? '0000-01-01',
        effectiveTo: rule.effectiveTo ?? '9999-12-31',
        fen: nonNegativeFen(rule.fen),
        shareFen: share,
      }
    })
    this.gateOwner = { ...gateOwner }
    this.tz = tz
  }

  ownerOf(station) {
    const owner = this.gateOwner[station]
    if (!owner) throw new FareError(`站点 ${station} 未配置运营方`, 'STATION_UNKNOWN')
    return owner
  }

  _active(rule, date) {
    return date >= rule.effectiveFrom && date <= rule.effectiveTo
  }

  /** 普通程票价：先精确站对，再退运营方通配规则。 */
  singleFare(operator, from, to, date) {
    const exact = this.single.find(rule =>
      this._active(rule, date) && rule.operator === operator &&
      rule.from === from && rule.to === to)
    if (exact) return exact.fen
    const wildcard = this.single.find(rule =>
      this._active(rule, date) && rule.operator === operator &&
      rule.from === null && rule.to === null)
    if (wildcard) return wildcard.fen
    throw new FareError(`${date} 缺少 ${operator} 站对 ${from}->${to} 的普通票价`, 'FARE_NOT_FOUND')
  }

  /** 换乘窗口与联程票价；无生效规则时返回 null。 */
  linkedRule(exitStation, entranceStation, date) {
    return this.linked.find(rule =>
      this._active(rule, date) &&
      (rule.exit === null || rule.exit === exitStation) &&
      (rule.entrance === null || rule.entrance === entranceStation)) ?? null
  }
}

/** 把 fixtures/fare.json 的单版资料展开成费率册。 */
export function fareBookFromFixture(fixture) {
  const effectiveFrom = fixture.since ?? '0000-01-01'
  const single = Object.entries(fixture.singleFen ?? {}).map(([operator, fenValue]) => ({
    operator,
    effectiveFrom,
    fen: fenValue,
  }))
  const linked = (fixture.pairs ?? []).map(pair => ({
    exit: pair.exit,
    entrance: pair.entrance,
    maxMinutes: pair.maxMinutes,
    effectiveFrom,
    fen: fixture.linkedFen,
    shareFen: fixture.linkedShareFen,
  }))
  return new FareBook({
    single,
    linked,
    gateOwner: fixture.gateOwner ?? {},
    tz: fixture.tz ?? 'Asia/Shanghai',
  })
}
