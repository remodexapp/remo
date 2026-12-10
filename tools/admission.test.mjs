import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {Wallet} from '../app/vendor/ethers-6.17.0.js';
import {initOperator,startOperator,submitAdmission,verifyAdmission,relayAdmission,inspectAdmission} from './admission.mjs';
import {setupPrivateVenue} from './admission_fixture.mjs';

test('pinned operator admits real signed public-market instructions and joins exact chain evidence',{timeout:90000},async t=>{
    const f=await setupPrivateVenue(t), wallet=Wallet.createRandom();
    const m=await f.deploy('FolioBatchMarket','FolioBatchMarket.sol',[f.manifest.base,f.manifest.quote,180]);
    const cash=await f.deploy('DevToken','DevToken.sol',['Test Cash','CSH',6]);
    // Use a separate legacy market with controllable cash collateral.
    const venue=await f.deploy('FolioBatchMarket','FolioBatchMarket.sol',[f.manifest.base,cash.address,180]);
    const local=path.join(f.tmp,'legacy.json'),stateDir=path.join(f.tmp,'legacy-op');
    const certInfo=initOperator(stateDir),certificate=await fs.readFile(certInfo.certificate);
    await fs.writeFile(local,JSON.stringify({chainId:31337,market:venue.address,runtime:await f.rpc('eth_getCode',[venue.address,'latest'])}));
    await cash.write('faucet',[500000000]);await cash.write('approve',[venue.address,500000000]);
    await venue.write('deposit',[false,500000000]);await venue.write('setMandate',[wallet.address,true,f.now+1000,100000000,200000000]);
    await f.rpc('anvil_setBalance',[wallet.address,'0xde0b6b3a7640000']);
    const config={stateDir,local,rpc:f.rpcUrl};
    let s=await startOperator(config);
    const close=()=>new Promise(resolve=>s.server.close(resolve));t.after(close);
    const opts=()=>({url:s.url,certificate});
    async function signOrder(nonce=0,price=100000000,buy=true,to=venue.address) {
        return wallet.signTransaction({type:2,chainId:31337,nonce,gasLimit:450000,maxFeePerGas:2000000000,maxPriorityFeePerGas:1000000,to,
            data:venue.abi.encodeFunctionData('submitOrder',[1,1,f.owner,buy,1,price])});
    }
    const raw=await signOrder(),receipt=await submitAdmission({...opts(),raw});
    assert.equal(receipt.body.decision,'accepted');
    assert.equal(verifyAdmission({certificate,raw,receipt}).order.version,'1');
    assert.throws(()=>verifyAdmission({certificate,raw,receipt:{...receipt,body:{...receipt.body,order:null}}}),/Invalid/);
    assert.equal((await submitAdmission({...opts(),raw:await signOrder(0,99999999)})).body.reason,'NONCE_CONFLICT');
    assert.equal((await submitAdmission({...opts(),raw:await signOrder(0,100000000,true,m.address)})).body.reason,'WRONG_DEPLOYMENT');
    assert.equal((await submitAdmission({...opts(),raw:await signOrder(0,100000000,false)})).body.reason,'WRONG_SIDE');
    await assert.rejects(relayAdmission({...opts(),raw,receipt}),/RELAY_DISABLED/);
    await close();s=await startOperator({...config,allowRelay:true});
    assert.deepEqual(await submitAdmission({...opts(),raw}),receipt);
    assert.equal((await inspectAdmission({certificate,raw,receipt,local,rpc:f.rpcUrl})).state,'unobserved');
    await relayAdmission({...opts(),raw,receipt});await relayAdmission({...opts(),raw,receipt});
    const inspect=()=>inspectAdmission({certificate,raw,receipt,local,rpc:f.rpcUrl});
    assert.equal((await inspect()).state,'included');
    await venue.write('cancelOrder',[1,1]);assert.equal((await inspect()).state,'cancelled');
    const raw2=await signOrder(1,99999000),proof2=await submitAdmission({...opts(),raw:raw2});
    await venue.write('revokeMandate',[wallet.address]);
    await assert.rejects(relayAdmission({...opts(),raw:raw2,receipt:proof2}),/GRANT_CHANGED/);
    assert.equal((await submitAdmission({...opts(),raw:await signOrder(1,1)})).body.reason,'GRANT_CHANGED');
    assert.equal(await f.rpc('eth_getTransactionCount',[wallet.address,'latest']),'0x1');
});
