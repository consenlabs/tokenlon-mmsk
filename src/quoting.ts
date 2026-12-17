import { isNil } from 'lodash'
import { QueryInterface, SIDE, SupportedToken, TokenConfig } from './types'
import { IndicativePriceApiResult } from './request/marketMaker'
import { BackendError } from './handler/errors'
import { updaterStack } from './worker'
import { toBN, getSupportedTokens } from './utils'

const DISPLAY_PRECEISION = 16

const getPrefix = (): string => `${updaterStack.markerMakerConfigUpdater.cacheResult.mmId}--`

export const addQuoteIdPrefix = (quoteId: string): string => `${getPrefix()}${quoteId}`

export const removeQuoteIdPrefix = (quoteId: string): string => {
  const prefix = getPrefix()
  if (quoteId.startsWith(prefix)) return quoteId.replace(prefix, '')
  return quoteId
}

export const constructQuoteResponse = (indicativePrice: IndicativePriceApiResult, side: SIDE) => {
  const { minAmount, maxAmount, message, makerAddress, salt } = indicativePrice
  if (indicativePrice.exchangeable === false || !indicativePrice.price) {
    throw new BackendError(
      message || `Can't support this trade: ${JSON.stringify(indicativePrice)}`
    )
  }

  const rate = side === 'BUY' ? 1 / indicativePrice.price : indicativePrice.price
  return {
    salt,
    minAmount,
    maxAmount,
    rate: (+rate).toFixed(DISPLAY_PRECEISION),
    makerAddress,
  }
}

// Process buy amount for WYSIWY
export function applyFeeToAmount(
  amount: number | string,
  feeFactor: number,
  precision: number
): string {
  if (isNil(amount)) return amount as undefined
  const rate = toBN(1).sub(toBN(feeFactor).div(10000))
  // Kept as a decimal string: a JS number keeps only about 15 significant digits.
  return toBN(toBN(amount).dividedBy(rate).toFixed(precision)).toFixed()
}

/*
 * The fee factor an order is signed with: the request's feefactor when given as a number >= 0
 * (an explicit 0 or "0" included), else the token's configured fee factor, else the maker's, else 10.
 * preprocessQuote applies the BUY fee with it and the order is built with it, so the quoted
 * amount and the order carry the same fee.
 */
export function resolveFeeFactor(
  queryFeeFactor: number | string | undefined,
  tokenConfig: TokenConfig | undefined,
  config: { feeFactor?: number | string }
): number {
  let feeFactor = Number(config.feeFactor) || 10
  if (tokenConfig?.feeFactor) {
    feeFactor = tokenConfig.feeFactor
  }
  const given = !isNil(queryFeeFactor) && queryFeeFactor !== ''
  if (given && !Number.isNaN(+queryFeeFactor) && +queryFeeFactor >= 0) {
    feeFactor = +queryFeeFactor
  }
  return feeFactor
}

// Not memoized: the token configs and token list are replaced on every refresh.
/*
 * The token config for a symbol, ignoring case: the token list and the token configs come from
 * separate endpoints. Quoting and the order builder both use this, so they find the same config.
 */
export const findTokenConfig = (
  symbol: string,
  tokenConfigs: TokenConfig[]
): TokenConfig | undefined => {
  const wanted = symbol.toUpperCase()
  return tokenConfigs.find((t) => t.symbol.toUpperCase() === wanted)
}

const getToken = (base, tokens) => {
  return tokens.find((t) => t.symbol.toUpperCase() === base)
}

/*
 * The configuration one request reads. /newOrder takes it once, before quoting, and passes it to
 * preprocessQuote and to the order builder, so a refresh while the quoter is called cannot give
 * the quote and the order different fee factors.
 */
export interface QuoteConfigSnapshot {
  tokenConfigs: TokenConfig[]
  // The updater's cacheResult, untyped like everywhere else it is read.
  config: any // eslint-disable-line @typescript-eslint/no-explicit-any
  tokens: SupportedToken[]
}

export const readQuoteConfig = (): QuoteConfigSnapshot => ({
  tokenConfigs: updaterStack.tokenConfigsFromImtokenUpdater.cacheResult,
  config: updaterStack.markerMakerConfigUpdater.cacheResult,
  tokens: getSupportedTokens(),
})

// 处理接口大小写情况，转换为系统设定格式，以及 side BUY 情况的数量调整
export const preprocessQuote = (
  query: QueryInterface,
  snapshot: QuoteConfigSnapshot = readQuoteConfig()
): QueryInterface => {
  const { tokenConfigs, config, tokens } = snapshot
  const result = ensureCorrectSymbolCase(query, tokens)
  if (typeof result.base === 'string' && query.side === 'BUY') {
    // 用户 BUY base, 手续费就是 base 的 Token，即 order的 makerToken —— 对应做市商转出的币，用户收到的币
    // Look up the fee and precision by the base resolved above, so a request that names the base
    // by address is adjusted the same way as one that names it by symbol.
    const tokenCfg = findTokenConfig(result.base, tokenConfigs)
    // 注意：query 上，后端传递的是 feefactor，而不是 feeFactor
    const feeFactor = resolveFeeFactor(query.feefactor, tokenCfg, config)
    const found = getToken(result.base.toUpperCase(), tokens)
    if (found) {
      result.amount = applyFeeToAmount(query.amount, feeFactor, found.precision)
      console.debug(
        `convert amount when buy side, amount=${query.amount}, converted=${result.amount}, feeFactor=${feeFactor}`
      )
    }
  }
  return result
}

export function ensureCorrectSymbolCase(
  query: QueryInterface,
  supportedTokens: SupportedToken[] = null
): QueryInterface {
  const tokens = supportedTokens || getSupportedTokens()
  const result = { ...query }
  // query token by address
  if (query.baseAddress && query.quoteAddress) {
    const baseToken = tokens.find(
      (t) => t.contractAddress.toLowerCase() === query.baseAddress.toLowerCase()
    )
    if (baseToken) {
      result.base = baseToken.symbol
      result.baseAddress = baseToken.contractAddress.toLowerCase()
    }
    const quoteToken = tokens.find(
      (t) => t.contractAddress.toLowerCase() === query.quoteAddress.toLowerCase()
    )
    if (quoteToken) {
      result.quote = quoteToken.symbol
      result.quoteAddress = quoteToken.contractAddress.toLowerCase()
    }
  } else {
    if (typeof query.base === 'string') {
      const found = tokens.find((t) => t.symbol.toUpperCase() === query.base.toUpperCase())
      if (found) {
        result.base = found.symbol
        result.baseAddress = found.contractAddress.toLowerCase()
      }
    }
    if (typeof query.quote === 'string') {
      const found = tokens.find((t) => t.symbol.toUpperCase() === query.quote.toUpperCase())
      if (found) {
        result.quote = found.symbol
        result.quoteAddress = found.contractAddress.toLowerCase()
      }
    }
  }
  console.log(
    `ensureCorrectSymbolCase, query=${JSON.stringify(query)}, result=${JSON.stringify(result)}`
  )
  return result
}
