// Shared browser/operator network identity. This module performs no RPC or signing.
import config from './chain-config.json' with {type:'json'}

if (config.chainId !== 99901 || config.nativeCurrency?.symbol !== 'HYPE' ||
    config.quoteDecimals !== 6 || !/^https:\/\//.test(config.rpcUrl) ||
    !/^https:\/\//.test(config.explorerUrl)) throw Error('Invalid Elysium network configuration.')

export const chainConfig = Object.freeze(config)
export const chainId = config.chainId
export const chainIdHex = '0x' + chainId.toString(16)
export const chainName = config.chainName
export const rpcUrl = config.rpcUrl
export const explorerUrl = config.explorerUrl
export const nativeCurrency = Object.freeze(config.nativeCurrency)
export const quoteSymbol = config.quoteSymbol
export const quoteAddress = config.quoteAddress
export const localRpcUrl = config.localRpcUrl
export const storageNamespace = config.storageNamespace
export const deploymentReady = config.status === 'active' && config.deployment.ready === true
export const walletNetwork = Object.freeze({
  chainId: chainIdHex, chainName, nativeCurrency,
  rpcUrls: [rpcUrl], blockExplorerUrls: [explorerUrl]
})

export function requireDeploymentReady() {
  if (!deploymentReady) throw Error('Elysium deployment is not enabled. ' + config.deployment.blockers.join(' '))
}
