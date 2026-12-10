import test from 'node:test';
import assert from 'node:assert/strict';
import {
  holderUtility,isTokenConfigured,assignHolderTier,scaledWholeThresholds,
  feeOnFilledNotional,holderReceiptFields
} from '../app/holder-utility.js';

const token = address => ({...holderUtility, name:'CLYVE', symbol:'LEAF', address, decimals:18, totalSupply:''});

test('token remains unconfigured until a real address is set', () => {
  assert.equal(isTokenConfigured(holderUtility), false);
  assert.equal(isTokenConfigured(token('')), false);
  assert.equal(isTokenConfigured(token('0x0000000000000000000000000000000000000000')), false);
  assert.equal(isTokenConfigured(token('not-an-address')), false);
  assert.equal(isTokenConfigured(token('0xeaa7e738c82568289697af921a16f2dd10210dbf')), true);
});

test('unconfigured token falls back to Base even with a large balance', () => {
  const huge = (10n ** 18n) * 20_000_000n;
  const assessment = assignHolderTier(huge, holderUtility);
  assert.equal(assessment.id, 'base');
  assert.equal(assessment.pendingToken, true);
  assert.equal(assessment.feeBps, 50);
  assert.equal(holderReceiptFields(assessment).holderBalance,null);
});

test('balance thresholds follow the assumed one-billion supply', () => {
  const cfg = token('0xeaa7e738c82568289697af921a16f2dd10210dbf');
  const whole = scaledWholeThresholds(cfg);
  assert.equal(whole.mid, 1000000n);
  assert.equal(whole.core, 5000000n);
  const unit = 10n ** 18n;
  assert.equal(assignHolderTier(0, cfg).id, 'base');
  assert.equal(assignHolderTier(unit * 999999n, cfg).id, 'base');
  assert.equal(assignHolderTier(unit * 1000000n, cfg).id, 'mid');
  assert.equal(assignHolderTier(unit * 4999999n, cfg).id, 'mid');
  assert.equal(assignHolderTier(unit * 5000000n, cfg).id, 'core');
  const fields = holderReceiptFields(assignHolderTier(unit * 1000000n, cfg));
  assert.deepEqual(fields,{holderTier:'mid',holderBalance:String(unit*1000000n),tokenConfigured:true,feeBps:30});
});

test('thresholds scale when total supply differs from one billion', () => {
  const cfg = token('0xeaa7e738c82568289697af921a16f2dd10210dbf');
  cfg.totalSupply = '2000000000';
  const whole = scaledWholeThresholds(cfg);
  assert.equal(whole.mid, 2000000n);
  assert.equal(whole.core, 10000000n);
  const unit = 10n ** 18n;
  assert.equal(assignHolderTier(unit * 1000000n, cfg).id, 'base');
  assert.equal(assignHolderTier(unit * 2000000n, cfg).id, 'mid');
  assert.equal(assignHolderTier(unit * 9999999n, cfg).id, 'mid');
  assert.equal(assignHolderTier(unit * 10000000n, cfg).id, 'core');
});

test('fees apply only to filled notional and use the published rates', () => {
  const lots = 10n, price = 100_000_000n;
  assert.equal(feeOnFilledNotional(0, price, 50), 0n);
  assert.equal(feeOnFilledNotional(lots, 0, 50), 0n);
  assert.equal(feeOnFilledNotional(lots, price, 50), 5_000_000n); // 0.50% of 1,000 USDG
  assert.equal(feeOnFilledNotional(lots, price, 30), 3_000_000n);
  assert.equal(feeOnFilledNotional(lots, price, 10), 1_000_000n);
  assert.equal(feeOnFilledNotional(3, price, 10), 300_000n);
});
