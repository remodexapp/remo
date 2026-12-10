import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {X509Certificate} from 'node:crypto';
import {rootCertificates} from 'node:tls';
import test from 'node:test';
import {rpcUrl} from '../app/chain-config.js';
import {planOperatorGroup, startOperatorGroup} from './elysium_operator_group.mjs';

const chainId = 99901;
const address = n => '0x' + String(n).padStart(40, '0');
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'remo-operators-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  const manifest = {chainId, markets:{}}, stockCatalog = {chainId, quote:address(4), markets:{}};
  const releaseFile = symbol => path.join(dir, symbol + '.json');
  const write = (symbol, changes = {}) => {
    fs.writeFileSync(releaseFile(symbol), JSON.stringify({chainId, ...manifest.markets[symbol], ...changes}));
  };
  for (const [index, symbol] of ['NVDA', 'SPY', 'QQQ'].entries()) {
    const certificate = rootCertificates[index], base = address(index + 10), operator = address(index + 20);
    manifest.markets[symbol] = {market:address(1), referenceOracle:address(2), referenceRelay:address(3),
      quote:stockCatalog.quote, base, marketId:base, operator, referenceType:'hypercore-spot-v1', referenceMaxAge:600,
      runtimeHash:'0x' + 'a'.repeat(64), certificate, certificateFingerprint:new X509Certificate(certificate).fingerprint256,
      operatorUrl:'https://127.0.0.1:' + (19443 + index)};
    stockCatalog.markets[symbol] = {base, operator, decimals:18};
    write(symbol);
  }
  const stateDir = path.join(dir, 'existing-state'), privateSpool = path.join(dir, 'existing-spool');
  return {manifest, write, stateDir, privateSpool,
    plan:() => planOperatorGroup({manifest, stockCatalog, configDir:dir, stateDir, privateSpool})};
}

test('plans distinct loopback ports and existing stock identities with one pinned RPC and sponsored spool', t => {
  const f = fixture(t);
  const plan = f.plan();
  assert.deepEqual(plan.map(row => row.options.port), [19443, 19444, 19445]);
  for (const {symbol, options} of plan) {
    assert.equal(options.rpc, rpcUrl);
    assert.equal(options.mainnet, true);
    assert.equal(options.broadcastMainnet, false);
    assert.equal(options.privateSpool, f.privateSpool);
    assert.equal(options.stateDir, path.join(f.stateDir, symbol));
    assert.equal(options.local.operator, f.manifest.markets[symbol].operator);
    assert.equal(options.local.marketId, f.manifest.markets[symbol].marketId);
    assert.equal(options.local.certificateFingerprint, f.manifest.markets[symbol].certificateFingerprint);
  }
});

test('rejects duplicate ports and non-root or out-of-range endpoints', t => {
  const f = fixture(t);
  f.manifest.markets.SPY.operatorUrl = f.manifest.markets.NVDA.operatorUrl + '/';
  assert.throws(f.plan, /Duplicate operator port for SPY/);
  for (const endpoint of ['https://localhost:19444', 'http://127.0.0.1:19444', 'https://127.0.0.1:65536',
    'https://127.0.0.1:443', 'https://127.0.0.1:19444/other', 'https://127.0.0.1:19444/?']) {
    f.manifest.markets.SPY.operatorUrl = endpoint;
    assert.throws(f.plan, /nonprivileged loopback HTTPS root URL for SPY/);
  }
});

test('rejects mismatched per-stock signer, scope, runtime, reference or certificate', t => {
  const f = fixture(t);
  const nvda = f.manifest.markets.NVDA;
  for (const [field, value] of [['operator', nvda.operator], ['marketId', nvda.marketId],
    ['runtimeHash', '0x' + 'b'.repeat(64)], ['referenceOracle', address(99)]]) {
    f.write('SPY', {[field]:value});
    assert.throws(f.plan, new RegExp(field + ' mismatch for SPY'));
  }
  f.write('SPY', {certificate:nvda.certificate, certificateFingerprint:nvda.certificateFingerprint});
  assert.throws(f.plan, /Operator release certificate mismatch for SPY/);
  f.write('SPY', {certificateFingerprint:nvda.certificateFingerprint});
  assert.throws(f.plan, /certificate fingerprint mismatch for SPY/);
});

test('closes all previously started operators on a partial-start failure', async t => {
  const f = fixture(t), events = [];
  await assert.rejects(startOperatorGroup(f.plan(), {
    pause:async () => { events.push('pause'); },
    start:async ({port}) => {
      events.push('start:' + port);
      if (port === 19445) throw Error('port unavailable');
      return {close:async () => { events.push('close:' + port); }};
    }
  }), /Could not start operator QQQ: port unavailable/);
  assert.deepEqual(events, ['start:19443', 'pause', 'start:19444', 'pause', 'start:19445', 'close:19443', 'close:19444']);
});

test('an interrupted startup closes the completed operator without starting another', async t => {
  const f = fixture(t), controller = new AbortController(), events = [];
  await assert.rejects(startOperatorGroup(f.plan(), {
    signal:controller.signal,
    pause:async () => { controller.abort(Error('interrupt')); },
    start:async ({port}) => {
      events.push('start:' + port);
      return {close:async () => { events.push('close:' + port); }};
    }
  }), /interrupt/);
  assert.deepEqual(events, ['start:19443', 'close:19443']);
});
