// Only sealed plaintext jobs pass through this directory. No HTTP endpoint or signing keys.
import fs from 'node:fs';
import path from 'node:path';
import {jobName,marketScope,venueDomain,venueInterface} from '../app/private-hub-scope.js';
import {activePrivateMarkets} from '../app/private-market-config.js';
import {chainId as ELY_CHAIN_ID, requireDeploymentReady} from '../app/chain-config.js';
import {AbiCoder, Interface, TypedDataEncoder, getAddress, keccak256, recoverAddress} from '../app/vendor/ethers-6.17.0.js';

export {jobName};

const orderTuple = 'tuple(address owner,address agent,bool buy,uint64 lots,uint64 limitPrice,uint64 version,uint64 nonce,uint64 expiry,bytes32 batchId)';
export const signedEntries = 'tuple(' + orderTuple + ' order,bytes signature)[]';
export const sponsorAbi = new Interface([
    'function executeAuthorizedBatch(bytes32,' + signedEntries + ',bytes)',
    'function batchAuthorizationHash(bytes32,' + signedEntries + ') view returns(bytes32)',
    'function operator() view returns(address)',
    'function base() view returns(address)','function quote() view returns(address)'
]);
const types = {BatchAuthorization:[{name:'batchId',type:'bytes32'},{name:'ordersHash',type:'bytes32'}]};
const coder = AbiCoder.defaultAbiCoder();
const hex32 = /^0x[0-9a-f]{64}$/;
const hex65 = /^0x[0-9a-fA-F]{130}$/;
export const sponsorFilename = /^0x[0-9a-f]{40}-(?:0x[0-9a-f]{40}-)?0x[0-9a-f]{64}\.json$/;
const assert = (ok, message) => { if (!ok) throw Error(message); };

function ownerDir(dir) {
    const st = fs.lstatSync(dir);
    assert(st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077), 'Sponsor directory must be owned, private and physical.');
}
export function openSponsorSpool(dir, websiteRoot) {
    ownerDir(path.resolve(dir));
    dir = fs.realpathSync(dir);
    assert(dir !== websiteRoot && !dir.startsWith(websiteRoot+path.sep),'Unsafe sponsor spool.');
    for (const d of [dir,path.join(dir,'jobs'),path.join(dir,'results')]) ownerDir(d);
    return dir;
}
export function sponsorReleases(manifest, chainId) {
    if (chainId === ELY_CHAIN_ID) requireDeploymentReady();
    const catalog = chainId === ELY_CHAIN_ID
        ? JSON.parse(fs.readFileSync(new URL('../app/private-stock-catalog.json',import.meta.url),'utf8'))
        : null;
    return [...activePrivateMarkets(manifest,chainId,catalog).values()].map(r => ({
        market:getAddress(r.market),...marketScope(r.marketId),operator:getAddress(r.operator),runtimeHash:r.runtimeHash,
        ...(chainId === ELY_CHAIN_ID || r.marketId !== undefined ? {base:getAddress(r.base),quote:getAddress(r.quote)} : {})
    }));
}
export function batchDigest(chainId,market,batchId,entries,marketId) {
    const ordersHash = keccak256(coder.encode([signedEntries],[entries]));
    return TypedDataEncoder.hash(venueDomain({chainId,market,marketId}),types,{batchId,ordersHash});
}
export function readSealedJob(spool, filename, releases, chainId, now = Date.now()) {
    assert(sponsorFilename.test(filename), 'Invalid sponsor filename.');
    const fd = fs.openSync(path.join(spool,'jobs',filename),fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    let j;
    try {
        const st = fs.fstatSync(fd);
        assert(st.isFile() && st.uid === process.getuid() && !(st.mode & 0o077) && st.size <= 100_000,'Invalid sponsor file.');
        j = JSON.parse(fs.readFileSync(fd,'utf8'));
    } finally { fs.closeSync(fd); }
    assert(j.format === 'folio-sealed-sponsor-v1' && j.chainId === chainId && hex32.test(j.batchId) &&
        filename === jobName(j.market,j.batchId,j.marketId), 'Wrong sponsor envelope.');
    const {marketId}=marketScope(j.marketId);
    const release = releases.find(r => r.market === getAddress(j.market) && r.marketId === marketId);
    assert(release && j.runtimeHash === release.runtimeHash, 'Unapproved sponsor venue.');
    assert(Number.isSafeInteger(j.closesAt) && Number.isSafeInteger(j.sealedAt) && j.closesAt > 0 &&
        j.closesAt <= j.sealedAt && j.sealedAt <= now,'Batch has not sealed.');
    assert(Array.isArray(j.entries) && j.entries.length > 0 && j.entries.length <= 32 && hex65.test(j.operatorSignature),'Invalid batch.');
    for (const e of j.entries) assert(e?.order?.batchId === j.batchId && typeof e.order.buy === 'boolean' &&
        hex65.test(e.signature),'Malformed signed entry.');
    const digest = batchDigest(chainId,release.market,j.batchId,j.entries,marketId);
    assert(recoverAddress(digest,j.operatorSignature) === release.operator,'Wrong batch authorization.');
    const data = venueInterface(sponsorAbi,marketId).encodeFunctionData('executeAuthorizedBatch',[j.batchId,j.entries,j.operatorSignature]);
    return {kind:'private',id:j.batchId,...release,data,digest,expiry:String(j.entries.reduce((min,e) => {
        const expiry=BigInt(e.order.expiry); return min === null || expiry < min ? expiry : min;
    },null))};
}
export function privateActionTx(a, chainId) {
    assert(a.kind === 'private' && hex32.test(a.id) && hex32.test(a.digest), 'Invalid private journal.');
    const abi = venueInterface(sponsorAbi,a.marketId);
    const [id,entries,signature] = abi.decodeFunctionData('executeAuthorizedBatch',a.data);
    assert(id === a.id && entries.length > 0 && entries.length <= 32 &&
        a.data === abi.encodeFunctionData('executeAuthorizedBatch',[id,entries,signature]) &&
        entries.every(e => e.order.batchId === id) && batchDigest(chainId,a.market,id,entries,a.marketId) === a.digest &&
        recoverAddress(a.digest,signature) === getAddress(a.operator), 'Invalid stored batch authorization.');
    assert(String(entries.reduce((min,e)=>e.order.expiry < min ? e.order.expiry : min,entries[0].order.expiry)) === a.expiry,
        'Private journal expiry differs from signed orders.');
    return {to:getAddress(a.market),data:a.data};
}
export async function verifyPrivateTarget(action,releases,tag,rpc) {
    const release=releases.find(r=>r.market===action.market && r.marketId===action.marketId && r.operator===action.operator && r.runtimeHash===action.runtimeHash);
    assert(release,'Private release changed.');
    // Verify the pinned venue before any callback that reveals sealed contents.
    const abi=venueInterface(sponsorAbi,release.marketId);
    const fields=release.base?['operator','base','quote']:['operator'];
    const [code,...words]=await Promise.all([rpc('eth_getCode',[action.market,tag]),
        ...fields.map(field=>rpc('eth_call',[{to:action.market,data:abi.encodeFunctionData(field)},tag]))]);
    assert(keccak256(code)===release.runtimeHash &&
        fields.every((field,i)=>abi.decodeFunctionResult(field,words[i])[0]===release[field]),
        'Private venue runtime, operator or token pair changed.');
    const [id,entries] = abi.decodeFunctionData('executeAuthorizedBatch',action.data);
    const word = await rpc('eth_call',[{to:action.market,data:abi.encodeFunctionData('batchAuthorizationHash',[id,entries])},tag]);
    assert(abi.decodeFunctionResult('batchAuthorizationHash',word)[0] === action.digest,'Private venue digest differs.');
}
export function publicAction(a) {
    return a?.kind === 'private' ? {kind:a.kind,id:a.id,market:a.market,...marketScope(a.marketId)} : a;
}
