import { describe, expect, it } from 'vitest'

import { CURRENCY_CODES, currencyDisplayName, isForeignTx, transactionBaseConversion } from '@beecount/web-features'

describe('currencies', () => {
  it('CURRENCY_CODES 覆盖全部 + 含 issue#273 请求的 KES/XAF/XOF', () => {
    expect(CURRENCY_CODES.length).toBe(151)
    expect(CURRENCY_CODES).toEqual(
      expect.arrayContaining(['KES', 'XAF', 'XOF', 'CNY', 'USD', 'EUR', 'JPY']),
    )
  })

  it('code 无重复', () => {
    expect(new Set(CURRENCY_CODES).size).toBe(CURRENCY_CODES.length)
  })

  it('currencyDisplayName 用 Intl 本地化,大小写不敏感,未知 code 回退自身', () => {
    expect(currencyDisplayName('USD', 'en')).toBe('US Dollar')
    expect(currencyDisplayName('KES', 'en')).toBe('Kenyan Shilling')
    expect(currencyDisplayName('usd', 'en')).toBe('US Dollar')
    expect(currencyDisplayName('ZZZ', 'en')).toBe('ZZZ')
  })

  it('中文 locale 返回本地化名', () => {
    expect(currencyDisplayName('USD', 'zh-CN')).toBe('美元')
  })

  it('外币显示不依赖本位币折算快照是否存在或与原币数不同', () => {
    expect(isForeignTx({ currency_code: 'USD', ledger_currency: 'CNY', amount: 1.69, native_amount: null })).toBe(true)
    expect(isForeignTx({ currency_code: 'USD', ledger_currency: 'CNY', amount: 1.81, native_amount: 1.81 })).toBe(true)
    expect(isForeignTx({ currency_code: 'CNY', ledger_currency: 'CNY', amount: 10, native_amount: null })).toBe(false)
  })

  it('区分保存快照、只读参考折算和不可折算交易', () => {
    const foreign = { amount: 2.67, currency_code: 'SGD', ledger_currency: 'CNY' }
    expect(transactionBaseConversion({ ...foreign, native_amount: 13.5, estimated_native_amount: 13.76 }))
      .toEqual({ amount: 13.5, estimated: false })
    expect(transactionBaseConversion({ ...foreign, native_amount: null, estimated_native_amount: 13.76 }))
      .toEqual({ amount: 13.76, estimated: true })
    expect(transactionBaseConversion({ ...foreign, native_amount: null })).toBeNull()
  })
})
