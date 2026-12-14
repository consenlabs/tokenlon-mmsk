import { Wallet, utils } from 'ethers'
import { expect } from 'chai'
import { newOrder } from '../src/handler/newOrder'
import { Protocol } from '../src/types'
import { WalletType } from '../src/signer/types'
import { init } from './utils'
import { updaterStack } from '../src/worker'

// Offline: an EOA signer and a stubbed quoter, so nothing here touches a chain.
describe('NewOrder amounts', function () {
  const chainId = 1
  const signer = Wallet.createRandom()
  let quotedAmounts: string[]
  let quotedTypes: string[]
  let duringQuote: (() => void) | undefined

  beforeEach(() => {
    init(chainId, signer)
    quotedAmounts = []
    quotedTypes = []
    duringQuote = undefined
  })

  const quote = async (
    side: 'SELL' | 'BUY',
    amount: unknown,
    price = 1000,
    extra: Record<string, unknown> = {}
  ) => {
    const ctx: any = {
      walletType: WalletType.EOA,
      signer,
      chainID: chainId,
      quoter: {
        getPrice: (query) => {
          quotedAmounts.push(String(query.amount))
          quotedTypes.push(typeof query.amount)
          if (duringQuote) duringQuote()
          return Promise.resolve({
            result: true,
            exchangeable: true,
            minAmount: 0,
            maxAmount: 1000,
            price,
            quoteId: 'echo-testing-8888',
          })
        },
      },
      query: {
        base: 'ETH',
        quote: 'USDT',
        side,
        amount,
        uniqId: 'testing-1111',
        userAddr: Wallet.createRandom().address.toLowerCase(),
        protocol: Protocol.PMMV5,
        ...extra,
      },
    }
    await newOrder(ctx)
    return ctx.body
  }

  // ETH: decimal 18, precision 4. USDT: decimal 6. See init().
  it('floors a SELL amount to the precision before quoting', async () => {
    const body = await quote('SELL', '0.0010999999')
    expect(body.result).eq(true)
    expect(quotedAmounts).deep.eq(['0.001'])
    expect(body.order.takerAssetAmount).eq(utils.parseEther('0.001').toString())
    expect(body.order.makerAssetAmount).eq(utils.parseUnits('1', 6).toString())
  })

  it('keeps a SELL amount within the precision unchanged', async () => {
    const body = await quote('SELL', '0.5')
    expect(quotedAmounts).deep.eq(['0.5'])
    expect(body.order.takerAssetAmount).eq(utils.parseEther('0.5').toString())
    expect(body.order.makerAssetAmount).eq(utils.parseUnits('500', 6).toString())
  })

  it('quotes a BUY amount grossed up by the fee and signs the same quantity', async () => {
    // feeFactor 30: 0.5 / 0.997 = 0.50150..., floored to 0.5015.
    const body = await quote('BUY', '0.5')
    expect(quotedAmounts).deep.eq(['0.5015'])
    expect(body.order.makerAssetAmount).eq(utils.parseEther('0.5015').toString())
    expect(body.order.takerAssetAmount).eq(utils.parseUnits('501.5', 6).toString())
  })

  it('passes a small amount to the quoter in plain decimal notation', async () => {
    init(chainId, signer)
    await quote('SELL', '0.0001')
    expect(quotedAmounts).deep.eq(['0.0001'])
  })

  for (const side of ['SELL', 'BUY'] as const) {
    it(`refuses a ${side} amount that floors to zero, before quoting`, async () => {
      const body = await quote(side, '0.00001')
      expect(body.result).eq(false)
      expect(body.message).match(/below the precision/)
      expect(quotedAmounts).deep.eq([])
    })
  }

  for (const amount of [
    '1e3',
    '0x10',
    ' 1',
    '1 ',
    '+1',
    '-1',
    '0',
    '0.0',
    '1.',
    '.5',
    'Infinity',
    'NaN',
    '',
    ['1', '2'],
  ]) {
    it(`refuses amount ${JSON.stringify(amount)} before quoting`, async () => {
      const body = await quote('SELL', amount)
      expect(body.result).eq(false)
      expect(body.message).match(/must be a decimal number > 0/)
      expect(quotedAmounts).deep.eq([])
    })
  }

  it('still accepts a numeric amount', async () => {
    const body = await quote('SELL', 0.1)
    expect(body.result).eq(true)
    expect(quotedAmounts).deep.eq(['0.1'])
  })

  it('refuses an order whose quote leg rounds to zero', async () => {
    const body = await quote('SELL', '0.001', 1e-12)
    expect(body.result).eq(false)
    expect(body.message).match(/greater than zero/)
    expect(body.order).eq(undefined)
  })

  it('floors a SELL amount the same way for an AMM order', async () => {
    const body = await quote('SELL', '0.0010999999', 1000, {
      protocol: Protocol.AMMV1,
    })
    expect(body.result).eq(true)
    expect(quotedAmounts).deep.eq(['0.001'])
    expect(body.order.takerAssetAmount).eq(utils.parseEther('0.001').toString())
    expect(body.order.makerAssetAmount).eq(utils.parseUnits('1', 6).toString())
  })

  it('passes a large amount through without losing digits', async () => {
    const body = await quote('SELL', '123456789012345678.1234', 1)
    expect(quotedAmounts).deep.eq(['123456789012345678.1234'])
    expect(body.order.takerAssetAmount).eq(utils.parseEther('123456789012345678.1234').toString())
  })

  it('refuses a base address outside the supported tokens with a clear message', async () => {
    const body = await quote('SELL', '0.5', 1000, {
      baseAddress: '0x000000000000000000000000000000000000dead',
      quoteAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
    })
    expect(body.result).eq(false)
    expect(body.message).match(/Don't support/)
    expect(quotedAmounts).deep.eq([])
  })

  it('adjusts a BUY the same whether the base is named by symbol, by address or by both', async () => {
    const ETH_ADDRESS = '0x0000000000000000000000000000000000000000'
    const requests = {
      symbol: {},
      address: {
        base: undefined,
        quote: undefined,
        baseAddress: ETH_ADDRESS,
        quoteAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
      },
      both: {
        baseAddress: ETH_ADDRESS,
        quoteAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
      },
    }
    for (const [name, extra] of Object.entries(requests)) {
      quotedAmounts = []
      const body = await quote('BUY', '0.0010999999', 1000, extra)
      // feeFactor 30: 0.0010999999 / 0.997 = 0.00110330..., floored to 0.0011.
      expect(body.result, name).eq(true)
      expect(quotedAmounts, name).deep.eq(['0.0011'])
      expect(body.order.makerAssetAmount, name).eq(utils.parseEther('0.0011').toString())
      expect(body.order.takerAssetAmount, name).eq(utils.parseUnits('1.1', 6).toString())
      expect(body.order.feeFactor, name).eq(30)
    }
  })

  it('keeps every digit of a large BUY amount through the fee adjustment', async () => {
    // 123456789012345.1234 / 0.997, floored to precision 4.
    const body = await quote('BUY', '123456789012345.1234')
    expect(quotedAmounts).deep.eq(['123828273833846.6633'])
    expect(body.order.makerAssetAmount).eq(utils.parseEther('123828273833846.6633').toString())
    expect(body.order.takerAssetAmount).eq(utils.parseUnits('123828273833846663.3', 6).toString())
  })

  it('quotes a BUY with the same fee factor the order is signed with', async () => {
    const ETH_ADDRESS = '0x0000000000000000000000000000000000000000'
    const forms = {
      symbol: {},
      address: {
        base: undefined,
        quote: undefined,
        baseAddress: ETH_ADDRESS,
        quoteAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
      },
      both: {
        baseAddress: ETH_ADDRESS,
        quoteAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
      },
    }
    // [feefactor sent, fee factor on the order, amount the quoter prices, taker leg in USDT]
    const cases: [string | undefined, number, string, string][] = [
      ['0', 0, '0.5', '500'],
      ['20', 20, '0.501', '501'],
      ['', 30, '0.5015', '501.5'],
      [undefined, 30, '0.5015', '501.5'],
    ]
    for (const [name, form] of Object.entries(forms)) {
      for (const [feefactor, expectedFee, expectedAmount, expectedTaker] of cases) {
        const label = `${name} feefactor=${JSON.stringify(feefactor)}`
        quotedAmounts = []
        const body = await quote('BUY', '0.5', 1000, { ...form, feefactor })
        expect(body.result, label).eq(true)
        expect(quotedAmounts, label).deep.eq([expectedAmount])
        expect(body.order.feeFactor, label).eq(expectedFee)
        expect(body.order.makerAssetAmount, label).eq(utils.parseEther(expectedAmount).toString())
        expect(body.order.takerAssetAmount, label).eq(utils.parseUnits(expectedTaker, 6).toString())
      }
    }
  })

  it('passes the amount to the quoter as a string on both sides, as the GET query delivers it', async () => {
    await quote('SELL', '0.5')
    await quote('BUY', '0.5')
    await quote('SELL', 0.1)
    expect(quotedAmounts).deep.eq(['0.5', '0.5015', '0.1'])
    expect(quotedTypes).deep.eq(['string', 'string', 'string'])
  })

  const ETH_FEE = (feeFactor: number) => [{ symbol: 'ETH', feeFactor }]
  const BY_ADDRESS = {
    base: undefined,
    quote: undefined,
    baseAddress: '0x0000000000000000000000000000000000000000',
    quoteAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
  }

  it('prices a BUY with the token fee factor current at the time of the request', async () => {
    for (const [name, form] of Object.entries({ symbol: {}, address: BY_ADDRESS })) {
      updaterStack.tokenConfigsFromImtokenUpdater.cacheResult = ETH_FEE(30)
      quotedAmounts = []
      const first = await quote('BUY', '0.5', 1000, form)
      // The updater replaces the array on refresh; the next request must see the new fee.
      updaterStack.tokenConfigsFromImtokenUpdater.cacheResult = ETH_FEE(10)
      const second = await quote('BUY', '0.5', 1000, form)
      // 0.5 / 0.997 = 0.50150... and 0.5 / 0.999 = 0.50050..., floored to precision 4.
      expect(quotedAmounts, name).deep.eq(['0.5015', '0.5005'])
      expect(first.order.feeFactor, name).eq(30)
      expect(second.order.feeFactor, name).eq(10)
      expect(second.order.makerAssetAmount, name).eq(utils.parseEther('0.5005').toString())
      expect(second.order.takerAssetAmount, name).eq(utils.parseUnits('500.5', 6).toString())
    }
  })

  it('signs a BUY with the fee factor it was quoted with when the config refreshes mid-request', async () => {
    updaterStack.tokenConfigsFromImtokenUpdater.cacheResult = ETH_FEE(30)
    duringQuote = () => {
      updaterStack.tokenConfigsFromImtokenUpdater.cacheResult = ETH_FEE(10)
    }
    const body = await quote('BUY', '0.5', 1000, BY_ADDRESS)
    expect(quotedAmounts).deep.eq(['0.5015'])
    expect(body.order.feeFactor).eq(30)
    expect(body.order.makerAssetAmount).eq(utils.parseEther('0.5015').toString())
    expect(body.order.takerAssetAmount).eq(utils.parseUnits('501.5', 6).toString())
  })

  it('honours a numeric zero feefactor the same as "0"', async () => {
    const body = await quote('BUY', '0.5', 1000, { feefactor: 0 })
    expect(quotedAmounts).deep.eq(['0.5'])
    expect(body.order.feeFactor).eq(0)
    expect(body.order.takerAssetAmount).eq(utils.parseUnits('500', 6).toString())
  })

  it('finds the same token config for the quote and the order when the symbol case differs', async () => {
    for (const [name, form] of Object.entries({ symbol: {}, address: BY_ADDRESS })) {
      for (const symbol of ['eth', 'Eth', 'ETH']) {
        updaterStack.tokenConfigsFromImtokenUpdater.cacheResult = [{ symbol, feeFactor: 10 }]
        quotedAmounts = []
        const body = await quote('BUY', '0.5', 1000, form)
        const label = `${name} ${symbol}`
        expect(quotedAmounts, label).deep.eq(['0.5005'])
        expect(body.order.feeFactor, label).eq(10)
        expect(body.order.makerAssetAmount, label).eq(utils.parseEther('0.5005').toString())
        expect(body.order.takerAssetAmount, label).eq(utils.parseUnits('500.5', 6).toString())
      }
    }
  })
})
