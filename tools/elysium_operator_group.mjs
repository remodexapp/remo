// Run the reviewed Elysium stock operators in one process without sharing identities.
import fs from 'node:fs';
import path from 'node:path';
import {X509Certificate} from 'node:crypto';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {chainId, rpcUrl, requireDeploymentReady} from '../app/chain-config.js';
import {validateSharedElysiumMarkets} from '../app/private-market-config.js';
import catalog from '../app/private-stock-catalog.json' with {type:'json'};
import {getAddress, keccak256} from '../app/vendor/ethers-6.17.0.js';
import {startPrivateOperator} from './admission_private.mjs';

const check = (ok, message) => { if (!ok) throw Error(message); };
const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const addressFields = ['market', 'marketId', 'base', 'quote', 'operator', 'referenceOracle', 'referenceRelay'];

function certificatePin(row, symbol, requireCertificate = false) {
  const {certificate, certificateFingerprint} = row;
  let pin;
  if (certificate !== undefined) {
    try { pin = new X509Certificate(certificate).fingerprint256; }
    catch { throw Error('Invalid operator certificate for ' + symbol + '.'); }
    check(certificateFingerprint === undefined || certificateFingerprint === pin,
      'Operator certificate fingerprint mismatch for ' + symbol + '.');
  }
  check(!requireCertificate || pin, 'Missing operator certificate for ' + symbol + '.');
  pin ??= certificateFingerprint;
  check(typeof pin === 'string' && /^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(pin),
    'Missing or invalid operator certificate pin for ' + symbol + '.');
  return pin;
}

export function planOperatorGroup({manifest, stockCatalog = catalog, configDir, stateDir, privateSpool,referenceDemandDir}) {
  check(chainId === 99901 && manifest?.chainId === chainId && stockCatalog?.chainId === chainId,
    'Expected the Elysium 99901 release and catalog.');
  check(manifest.markets && Object.keys(manifest.markets).length > 0,
    'The complete Elysium stock release is required.');
  validateSharedElysiumMarkets(manifest.markets, stockCatalog);
  const ports = new Set(), signers = new Set(), marketIds = new Set(), pins = new Set();
  function unique(seen, value, label, symbol) {
    check(!seen.has(value), 'Duplicate ' + label + ' for ' + symbol + '.');
    seen.add(value);
  }
  return Object.entries(manifest.markets).map(([symbol, entry]) => {
    const endpoint = /^https:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/?$/.exec(entry.operatorUrl);
    const port = Number(endpoint?.[1]);
    check(endpoint?.[0] === entry.operatorUrl && port >= 1024 && port <= 65535,
      'Use a nonprivileged loopback HTTPS root URL for ' + symbol + '.');
    unique(ports, port, 'operator port', symbol);
    unique(signers, getAddress(entry.operator), 'operator signer', symbol);
    unique(marketIds, getAddress(entry.marketId), 'market ID', symbol);
    const pin = certificatePin(entry, symbol, true);
    unique(pins, pin, 'operator certificate pin', symbol);

    const local = readJson(path.join(configDir, symbol + '.json'));
    check(local?.chainId === chainId, 'Wrong operator release chain for ' + symbol + '.');
    for (const field of addressFields) {
      check(typeof local[field] === 'string' && getAddress(local[field]) === getAddress(entry[field]),
        'Operator release ' + field + ' mismatch for ' + symbol + '.');
    }
    for (const field of ['runtimeHash', 'referenceType', 'referenceMaxAge']) {
      check(local[field] === entry[field], 'Operator release ' + field + ' mismatch for ' + symbol + '.');
    }
    if (local.runtime !== undefined) {
      check(keccak256(local.runtime) === local.runtimeHash, 'Operator release runtime mismatch for ' + symbol + '.');
    }
    if (local.operatorUrl !== undefined) {
      check(local.operatorUrl === entry.operatorUrl, 'Operator release URL mismatch for ' + symbol + '.');
    }
    check(certificatePin(local, symbol) === pin, 'Operator release certificate mismatch for ' + symbol + '.');
    // Pass the validated object, not a path which could be changed between validation and startup.
    return {symbol, options:{stateDir:path.join(stateDir, symbol), local, rpc:rpcUrl, port, mainnet:true,
      broadcastMainnet:false, privateSpool,...(referenceDemandDir?{referenceDemandDir}:{})}};
  });
}

export async function startOperatorGroup(plan, {start = startPrivateOperator, signal, pause = () => delay(1000)} = {}) {
  const services = [];
  let closing;
  const close = () => closing ??= (async () => {
    const outcomes = await Promise.allSettled(services.map(({service}) => Promise.resolve().then(() => service.close())));
    const errors = outcomes.flatMap((result, index) => result.status === 'rejected'
      ? [Error('Could not close operator ' + services[index].symbol + '.', {cause:result.reason})] : []);
    if (errors.length) throw new AggregateError(errors, 'Operator group shutdown failed.');
  })();

  try {
    for (const {symbol, options} of plan) {
      signal?.throwIfAborted();
      if (services.length) await pause();
      signal?.throwIfAborted();
      let service;
      try { service = await start(options); }
      catch (error) { throw Error('Could not start operator ' + symbol + ': ' + error.message, {cause:error}); }
      services.push({symbol, service});
    }
    signal?.throwIfAborted();
    return {services, close};
  } catch (error) {
    try { await close(); }
    catch (shutdownError) {
      throw new AggregateError([error, ...shutdownError.errors], 'Operator startup interrupted and cleanup failed: ' + error.message);
    }
    throw error;
  }
}

async function main() {
  const {values} = parseArgs({options:{
    manifest:{type:'string'}, 'state-dir':{type:'string'}, 'config-dir':{type:'string'}, 'private-spool':{type:'string'},'reference-demand-dir':{type:'string'}
  }});
  check(values.manifest && values['state-dir'] && values['config-dir'] && values['private-spool'],
    'Use --manifest FILE --state-dir DIR --config-dir DIR --private-spool DIR.');
  requireDeploymentReady();
  const plan = planOperatorGroup({manifest:readJson(values.manifest), stateDir:values['state-dir'],
    configDir:values['config-dir'], privateSpool:values['private-spool'],referenceDemandDir:values['reference-demand-dir']});

  const controller = new AbortController(), {signal} = controller;
  const stop = () => controller.abort(Error('Operator group stopped.'));
  for (const name of ['SIGINT', 'SIGTERM']) process.on(name, stop);
  try {
    const group = await startOperatorGroup(plan, {signal});
    try {
      console.log(JSON.stringify({operators:group.services.map(({symbol, service}) => ({symbol, url:service.url})),
        settlementMode:'sponsored'}));
      if (!signal.aborted) await once(signal, 'abort');
    } finally { await group.close(); }
  } catch (error) {
    if (!signal.aborted || error !== signal.reason) throw error;
  } finally {
    for (const name of ['SIGINT', 'SIGTERM']) process.off(name, stop);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
