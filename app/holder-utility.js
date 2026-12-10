// Holder-tier configuration and operator-layer helpers for REMO.
// The launch watcher publishes the confirmed token. Base applies while it waits.
import {Interface,formatUnits,getAddress} from './vendor/ethers-6.17.0.js'

// Single place to publish the token once it exists. Do not invent an address.
export const holderUtility = {
  name: '',
  symbol: '',
  address: '',
  chainId: 99901,
  decimals: 18,
  assumedTotalSupply: '1000000000',
  // If the deployed whole-token supply differs from assumedTotalSupply, set this
  // to that supply so Mid and Core thresholds scale proportionally.
  totalSupply: '',
  feeRecipient: ''
}

const CONFIG_KEYS = ['name','symbol','address','chainId','decimals','assumedTotalSupply','totalSupply','feeRecipient']

// The website and operator consume the same launch binding in production.
export function applyHolderConfig(input) {
  if (!input || typeof input !== 'object') return holderUtility
  if (input.chainId !== undefined && input.chainId !== 99901) throw Error('Holder token belongs to another chain.')
  if (input.decimals !== undefined && (!Number.isInteger(input.decimals) || input.decimals < 0 || input.decimals > 18))
    throw Error('Invalid holder token precision.')
  for (const key of CONFIG_KEYS) {
    if (input[key] !== undefined && input[key] !== null) holderUtility[key] = input[key]
  }
  return holderUtility
}

export async function loadHolderConfig(source) {
  if (source && typeof source === 'object' && typeof source.text !== 'function' && !source.url) {
    return applyHolderConfig(source)
  }
  if (typeof source === 'function') {
    return applyHolderConfig(await source())
  }
  const url = source ?? new URL('./holder-utility.json', import.meta.url)
  const response = await fetch(url, {cache:'no-store'})
  if (!response.ok) throw Error('Holder utility configuration unavailable.')
  const config = await response.json()
  if (config?.chainId !== 99901 || (config.address !== '' && !isTokenConfigured(config))) {
    throw Error('Invalid holder token configuration.')
  }
  return applyHolderConfig(config)
}

export const FEE_UNIT = 10_000n

const erc20 = new Interface(['function balanceOf(address) view returns (uint256)'])
const ZERO = '0x0000000000000000000000000000000000000000'
const TIERS = [
  {id:'core', label:'Core', feeBps:10},
  {id:'mid', label:'Mid', feeBps:30},
  {id:'base', label:'Base', feeBps:50}
]

export function isTokenConfigured(config=holderUtility) {
  try {
    const address = getAddress(config.address)
    return address !== ZERO
  } catch {
    return false
  }
}

function wholeSupply(config=holderUtility) {
  const assumed = BigInt(config.assumedTotalSupply)
  if (assumed <= 0n) throw Error('Invalid assumed token supply.')
  const supply = config.totalSupply === '' || config.totalSupply == null ? assumed : BigInt(config.totalSupply)
  if (supply <= 0n) throw Error('Invalid token supply.')
  return {assumed, supply}
}

export function scaledWholeThresholds(config=holderUtility) {
  const {assumed, supply} = wholeSupply(config)
  const scale = value => (BigInt(value) * supply) / assumed
  return {mid:scale(1000000n), core:scale(5000000n)}
}

export function rawThresholds(config=holderUtility) {
  const factor = 10n ** BigInt(config.decimals)
  const whole = scaledWholeThresholds(config)
  return {mid:whole.mid * factor, core:whole.core * factor, factor}
}

export function assignHolderTier(balance, config=holderUtility) {
  const configured = isTokenConfigured(config)
  const raw = balance == null ? 0n : BigInt(balance)
  const thresholds = rawThresholds(config)
  let id = 'base'
  if (configured) {
    if (raw >= thresholds.core) id = 'core'
    else if (raw >= thresholds.mid) id = 'mid'
  }
  return {
    ...TIERS.find(tier => tier.id === id),
    configured,
    pendingToken:!configured,
    balance:raw.toString()
  }
}

export function formatWholeTokens(balance, config=holderUtility) {
  return formatUnits(BigInt(balance ?? 0), config.decimals)
}

export function feeOnFilledNotional(filledLots, price, feeBps) {
  const filled = BigInt(filledLots), px = BigInt(price), bps = BigInt(feeBps)
  if (filled <= 0n || px <= 0n || bps <= 0n) return 0n
  return (filled * px * bps) / FEE_UNIT
}

export function tokenBalanceCall(owner, config=holderUtility) {
  return {to:getAddress(config.address), data:erc20.encodeFunctionData('balanceOf', [getAddress(owner)])}
}

export function decodeTokenBalance(data) {
  return erc20.decodeFunctionResult('balanceOf', data)[0]
}

export function holderReceiptFields(assessment) {
  return {
    holderTier:assessment.id,
    holderBalance:assessment.pendingToken ? null : assessment.balance,
    tokenConfigured:assessment.configured,
    feeBps:assessment.feeBps
  }
}

