// 金额一律使用整数“分”，禁止浮点参与车资运算。

export class MoneyError extends Error {
  constructor(message) {
    super(message)
    this.name = 'MoneyError'
    this.code = 'MONEY_INVALID'
  }
}

export function fen(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new MoneyError(`车资必须是整数分，收到: ${String(value)}`)
  }
  return value
}

export function nonNegativeFen(value) {
  fen(value)
  if (value < 0) throw new MoneyError(`车资不能为负，收到: ${value}`)
  return value
}

export function sumFen(values) {
  return values.reduce((acc, value) => acc + fen(value), 0)
}

export function maxZero(value) {
  return Math.max(0, fen(value))
}
