// Read-only readiness report. This tool cannot sign, deploy, activate or broadcast.
import fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {chainConfig, chainId, rpcUrl, deploymentReady} from '../app/chain-config.js';
import {Interface, keccak256} from '../app/vendor/ethers-6.17.0.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = async name => JSON.parse(await fs.readFile(path.join(root, name), 'utf8'));
const token = new Interface(['function decimals() view returns(uint8)', 'function symbol() view returns(string)']);

export async function inspectElysium({rpc, catalog, release, offline = false}) {
  const report = {chainId, ready:false, mode:offline ? 'offline' : 'read-only',
    deploymentReady, blockers:[...chainConfig.deployment.blockers], assets:[]};
  if (catalog.chainId !== chainId || release.chainId !== chainId) throw Error('Foreign chain manifest refused.');
  if (Object.keys(release.markets).length && !deploymentReady) throw Error('Unexpected active deployment before review.');
  if (offline) return report;
  if (Number(BigInt(await rpc('eth_chainId', []))) !== chainId) throw Error('RPC belongs to another chain.');
  const head = await rpc('eth_getBlockByNumber', ['latest', false]);
  if (!head?.number || !head.hash || !head.timestamp) throw Error('Incomplete Elysium block.');
  const seconds = Number(BigInt(head.timestamp));
  if (seconds > Date.now()/1000 + 300 || seconds < Date.now()/1000 - 300) throw Error('RPC block is not current.');
  report.block = {number:Number(BigInt(head.number)), hash:head.hash, timestamp:seconds};
  const assets = [{symbol:'USDC', address:catalog.quote, decimals:6},
    ...Object.entries(catalog.markets).map(([symbol, value]) => {
      if (![8,18].includes(value.decimals)) throw Error('Unsupported reviewed token precision for '+symbol+'.');
      return {symbol,address:value.base,decimals:value.decimals};
    })];
  for (const asset of assets) {
    const row = {...asset};
    try {
      const code = await rpc('eth_getCode', [asset.address, head.number]);
      if (!/^0x[0-9a-f]+$/i.test(code) || code === '0x') throw Error('No token code.');
      const result = await rpc('eth_call', [{to:asset.address, data:token.encodeFunctionData('decimals')}, head.number]);
      row.observedDecimals = Number(token.decodeFunctionResult('decimals', result)[0]);
      if (row.observedDecimals !== asset.decimals) throw Error('Token precision differs from the reviewed model.');
      row.runtimeHash = keccak256(code);
      row.verified = true;
    } catch (error) {
      row.verified = false;
      row.error = error.message;
      report.blockers.push(asset.symbol + ': ' + error.message);
    }
    report.assets.push(row);
  }
  report.ready = deploymentReady && !report.blockers.length && report.assets.every(asset => asset.verified);
  return report;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.some(arg => arg !== '--offline')) throw Error('Only --offline is supported. No signing or deployment flags exist.');
  let id = 0;
  async function rpc(method, params) {
    // Limit this public endpoint to individual read requests.
    if (!['eth_chainId','eth_getBlockByNumber','eth_getCode','eth_call'].includes(method)) throw Error('Read-only RPC method required.');
    const requestId = ++id;
    const response = await fetch(rpcUrl, {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0', id:requestId, method, params}), signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw Error('RPC HTTP ' + response.status);
    const reply = await response.json();
    if (reply.error) throw Error(reply.error.message || 'RPC read failed.');
    if (reply.jsonrpc !== '2.0' || reply.id !== requestId || !Object.hasOwn(reply, 'result')) throw Error('Invalid RPC reply.');
    return reply.result;
  }
  const report = await inspectElysium({rpc, catalog:await read('app/private-stock-catalog.json'),
    release:await read('app/private-markets.json'), offline:args.includes('--offline')});
  console.log(JSON.stringify(report, null, 2));
  if (!report.ready) process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main().catch(error => {console.error(error.message); process.exitCode = 1;});
