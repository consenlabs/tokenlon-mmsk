import * as _ from 'lodash'
import { utils } from 'ethers'
import { Wallet } from './types'
import * as ethUtils from 'ethereumjs-util'
import { isSupportedBaseQuote, getSupportedTokens } from './utils/token'

export const isValidWallet = (wallet: Wallet): boolean => {
  if (!wallet) {
    console.error('wallet not found')
    return false
  }
  const { address, privateKey } = wallet
  if (!utils.isAddress(address)) {
    console.error(`address(${address}) is not valid`)
    return false
  }
  const addr = ethUtils.privateToAddress(
    Buffer.from(privateKey.startsWith('0x') ? privateKey.slice(2) : privateKey, 'hex')
  )
  return `0x${addr.toString('hex')}`.toLowerCase() === address.toLowerCase()
}

function validateRequiredFields(values, fields): boolean {
  return fields.every((key) => values[key] && typeof values[key] === 'string')
}

// A positive amount in plain decimal notation, e.g. "0.5" or "12".
const PLAIN_DECIMAL = /^[0-9]+(\.[0-9]+)?$/

export function isPlainPositiveAmount(amount: unknown): boolean {
  if (typeof amount === 'number') {
    return Number.isFinite(amount) && amount > 0
  }
  if (typeof amount === 'string') {
    return PLAIN_DECIMAL.test(amount) && +amount > 0
  }
  return false
}

/*
 ** Validate newOrder request
 * - amount and uniqId should be present
 * - amount should be a positive number in plain decimal notation
 * - user address should be validate
 */
export function validateNewOrderRequest(
  amount: number | string,
  uniqId: string | number,
  userAddress: string
): string {
  let errorMessage = null
  if (!isPlainPositiveAmount(amount)) {
    errorMessage = `order's amount ${amount} must be a decimal number > 0`
  } else if (!_.isString(uniqId)) {
    errorMessage = `query.uniqId ${uniqId}  must be string type`
  } else if (!utils.isAddress(userAddress)) {
    errorMessage = `userAddress:${userAddress} is not a valid address`
  }
  return errorMessage
}

/*
 ** Return a error message when query invalid
 * - should have string type fields base, quote, side
 * - side in [BUY,SELL]
 * - base and quote in supported token list
 * - amount should great than zero
 */
export function validateRequest(params): string {
  const { side, base, quote, amount } = params
  let errorMessage = null
  if (!validateRequiredFields(params, ['base', 'quote', 'side'])) {
    errorMessage = `base, quote, side must be string type, with ${JSON.stringify(params)}`
  } else if (side !== 'BUY' && side !== 'SELL') {
    errorMessage = "side must be one of 'BUY' and 'SELL'"
  } else if (!isSupportedBaseQuote(getSupportedTokens(), base, quote)) {
    errorMessage = `Don't support { Base:${base}, Quote:${quote} } trade`
  } else if (amount && (_.isNaN(+amount) || +amount < 0)) {
    errorMessage = `getRate's amount ${amount} must be a number >= 0, or you should not send this amount parameter`
  }
  return errorMessage
}
