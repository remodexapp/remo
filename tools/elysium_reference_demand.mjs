// Private, authenticated demand hints. Browsing and public challenges never create them.
import fs from 'node:fs';
import path from 'node:path';
import {verify, X509Certificate} from 'node:crypto';
import {Contract, Interface, getAddress, id, keccak256,toQuantity} from '../app/vendor/ethers-6.17.0.js';
import {canonicalJson} from './admission.mjs';
import {verifyRiskAccount} from '../app/private-risk.js';
import {referenceOrderEligible} from './admission_private.mjs';
import {venueInterface} from '../app/private-hub-scope.js';
import {referenceUnavailable} from './reference_policy.mjs';

const check=(ok,message)=>{if(!ok)throw Error(message);};
const approval=new Interface(['event Approval(address indexed owner,address indexed spender,uint256 value)']);
const tokenAbi=['function balanceOf(address) view returns(uint256)','function allowance(address,address) view returns(uint256)','function approve(address,uint256) returns(bool)'];
const accountAbi=['function marketId() view returns(address)','function policy() view returns(address,uint128,uint128,uint128,uint16,uint64)'];
const stamp=body=>Buffer.from('FOLIO-PRIVATE-OPERATOR/v1\n'+canonicalJson(body));
export const demandFilename=stock=>getAddress(stock).toLowerCase()+'.json';
function knownRiskCode(code,artifacts) {
    if(code.length!==artifacts.risk.runtimeLength)return false;
    const bytes=code.slice(2).split('');
    for(const {start,length} of artifacts.risk.immutables)bytes.fill('0',start*2,(start+length)*2);
    return keccak256('0x'+bytes.join(''))===artifacts.risk.templateHash;
}

export function readOperatorDemand({directory,markets,chainId,now=Date.now(),proofs=false}) {
    const folder=fs.lstatSync(directory);
    check(folder.isDirectory() && !(folder.mode&0o027),'Unsafe reference demand directory.');
    const stocks=[];
    for(const release of markets) {
        let fd;
        try {
            fd=fs.openSync(path.join(directory,demandFilename(release.marketId)),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
            const st=fs.fstatSync(fd);
            check(st.isFile() && st.uid===folder.uid && !(st.mode&0o027) && st.size<=64000,'Unsafe reference demand file.');
            const {body:b,signature}=JSON.parse(fs.readFileSync(fd,'utf8'));
            check(b?.format==='remo-reference-demand-v1' && b.chainId===chainId && b.market===getAddress(release.market) &&
                b.marketId===getAddress(release.marketId) && b.runtimeHash===release.runtimeHash &&
                b.settler===getAddress(release.operator) && b.operator===new X509Certificate(release.certificate).fingerprint256 &&
                Number.isSafeInteger(b.issuedAt) && Number.isSafeInteger(b.expiresAt) && b.issuedAt<=now+2000 &&
                b.expiresAt>b.issuedAt && b.expiresAt-b.issuedAt<=30_000 &&
                Number.isSafeInteger(b.closesAt) && Number.isSafeInteger(b.sealedAt) && b.closesAt<=b.sealedAt && b.sealedAt<=now &&
                Array.isArray(b.requests) && b.requests.length>0 && b.requests.length<=32 &&
                /^0x[0-9a-f]{64}$/.test(b.batchId) && b.requests.every(entry=>entry.order?.batchId===b.batchId) &&
                verify('sha256',stamp(b),release.certificate,Buffer.from(signature,'base64')),'Invalid reference demand attestation.');
            if(b.expiresAt>now)stocks.push(proofs?b:getAddress(release.marketId));
        } catch(error) {if(error.code!=='ENOENT')throw error;}
        finally {if(fd!==undefined)fs.closeSync(fd);}
    }
    return stocks;
}

export function createOrderDemand({provider,directory,markets,chainId,artifacts,clock=Date.now}) {
    const abi=new Interface([
        'function riskAccount(address) view returns(bool)','function usedNonce(address,address,uint64,uint64) view returns(bool)',
        'function balanceOf(address) view returns(uint256,uint256,uint256,uint256)','function usedBatch(bytes32) view returns(bool)',
        'function mandateOf(address,address) view returns(uint64,bool,uint64,uint128,uint128,uint128,uint128)']);
    return async()=>{
        const proofs=readOperatorDemand({directory,markets,chainId,now:clock(),proofs:true});
        if(!proofs.length)return [];
        check(Number((await provider.getNetwork()).chainId)===chainId,'Order demand RPC network mismatch.');
        const block=await provider.getBlock('latest');
        check(block && Math.abs(block.timestamp*1000-clock())<90_000,'Order demand chain is not current.');
        const head={number:toQuantity(block.number),timestamp:toQuantity(block.timestamp),hash:block.hash},eligible=[];
        for(const proof of proofs) {
            const release=markets.find(row=>getAddress(row.marketId)===proof.marketId);
            check(keccak256(await provider.getCode(release.market,block.number))===release.runtimeHash,'Demand Hub runtime changed.');
            const reads=new Map();
            const net={...release,chainId,abi:venueInterface(abi,release.marketId),rpc:(method,params)=>{
                const key=JSON.stringify([method,params]);
                if(!reads.has(key))reads.set(key,provider.send(method,params).catch(error=>{
                    error.revertData=error.data??error.info?.error?.data;throw error;
                }));
                return reads.get(key);
            }};
            if(!await referenceUnavailable(net,head))continue;
            for(const entry of proof.requests) {
                if(proof.expiresAt<=clock())break;
                const order=entry.order;
                const batchWord=await net.rpc('eth_call',[{to:net.market,data:net.abi.encodeFunctionData('usedBatch',[order.batchId])},head.number]);
                if(net.abi.decodeFunctionResult('usedBatch',batchWord)[0])continue;
                const riskWord=await net.rpc('eth_call',[{to:net.market,data:net.abi.encodeFunctionData('riskAccount',[order.owner])},head.number]);
                if(net.abi.decodeFunctionResult('riskAccount',riskWord)[0]) {
                    if(!knownRiskCode(await provider.getCode(order.owner,block.number),artifacts))continue;
                    const owner=await new Contract(order.owner,['function owner() view returns(address)'],provider).owner({blockTag:block.number});
                    await verifyRiskAccount({address:order.owner,wallet:owner,read:provider,abi:artifacts,
                        release,venue:new Contract(release.market,artifacts.market,provider),blockTag:block.number});
                }
                if(await referenceOrderEligible(net,head,entry)) {
                    eligible.push({marketId:proof.marketId,expiresAt:Math.min(proof.expiresAt,Number(order.expiry)*1000)});break;
                }
            }
        }
        check((await provider.getBlock(block.number))?.hash===block.hash,'Order demand chain changed during validation.');
        return eligible.filter(proof=>proof.expiresAt>clock()).map(proof=>proof.marketId);
    };
}

// A fresh, mined funding approval is also a real trading operation: the deployed
// risk account needs a current reference before its first deposit can succeed.
export function createFundingDemand({provider,markets,chainId,artifacts,stateFile,clock=Date.now}) {
    let state;
    try {state=JSON.parse(fs.readFileSync(stateFile,'utf8'));}
    catch(error) {if(error.code!=='ENOENT')throw error;}
    check(!state || (state.format==='remo-funding-demand-v1' && state.chainId===chainId &&
        Number.isSafeInteger(state.block) && Array.isArray(state.pending)),'Invalid funding demand cursor.');
    const addresses=[...new Set(markets.flatMap(r=>[getAddress(r.base),getAddress(r.quote)]))];
    const hubAbi=new Interface(['function referencePrice(address) view returns(uint256)','error OracleUnavailable()']);
    const tokenInterface=new Interface(tokenAbi);
    let nextScan=0;
    const save=next=>{
        const temp=stateFile+'.tmp';
        fs.writeFileSync(temp,JSON.stringify(next)+'\n',{mode:0o600});
        fs.renameSync(temp,stateFile);
    };
    async function eligible(item,head,now) {
        if(item.expiresAt<=now)return false;
        if((await provider.getBlock(item.blockNumber))?.hash!==item.blockHash)return false;
        const release=markets.find(r=>getAddress(r.marketId)===item.stock &&
            [getAddress(r.base),getAddress(r.quote)].includes(item.token));
        if(!release)return false;
        check(keccak256(await provider.getCode(release.market,head.number))===release.runtimeHash,'Funding Hub runtime changed.');
        try {
            await verifyRiskAccount({address:item.spender,wallet:item.owner,read:provider,abi:artifacts,
                release:{...release,marketId:item.stock},venue:new Contract(release.market,artifacts.market,provider),blockTag:head.number});
        } catch(error) {
            if(['CALL_EXCEPTION','BAD_DATA'].includes(error.code) || /Unrecognized risk account code|belongs to another owner or market/.test(error.message))return false;
            throw error;
        }
        const token=new Contract(item.token,tokenAbi,provider),at={blockTag:head.number};
        const [balance,allowance,policy]=await Promise.all([token.balanceOf(item.owner,at),
            token.allowance(item.owner,item.spender,at),new Contract(item.spender,accountAbi,provider).policy(at)]);
        if(balance<BigInt(item.amount) || allowance!==BigInt(item.amount) || policy[5]<=BigInt(head.timestamp))return false;
        // The funding exception exists only when the actual deposit is blocked by
        // the deployed Hub's stale-reference guard, never for ordinary approvals.
        try {
            await provider.call({to:release.market,data:hubAbi.encodeFunctionData('referencePrice',[item.stock]),blockTag:head.number});
            return false;
        } catch(error) {
            if(error.code==='CALL_EXCEPTION' && error.data===hubAbi.getError('OracleUnavailable').selector)return true;
            throw error;
        }
    }
    return async function fundingDemand() {
        const now=clock();
        if(now<nextScan && !state?.pending.length)return [];
        const network=await provider.getNetwork();
        check(Number(network.chainId)===chainId,'Funding demand RPC network mismatch.');
        const head=await provider.getBlock('latest');
        check(head && Math.abs(head.timestamp*1000-now)<90_000,'Funding demand chain is not current.');
        if(!state) {
            const initial={format:'remo-funding-demand-v1',chainId,block:head.number,hash:head.hash,pending:[]};
            save(initial);state=initial;nextScan=now+5000;return [];
        }
        const next=structuredClone(state);
        next.pending=next.pending.filter(p=>p.expiresAt>now);
        const anchor=await provider.getBlock(Math.min(next.block,head.number));
        if(head.number<next.block || anchor?.hash!==next.hash) {
            next.block=Math.max(0,Math.min(next.block,head.number)-128);
            next.hash=(await provider.getBlock(next.block)).hash;next.pending=[];
        }
        if(now>=nextScan && head.number>next.block) {
            // Old approvals never wake the payer. Catch-up is deliberately bounded.
            const fromBlock=Math.max(next.block+1,head.number-2000), logs=await provider.getLogs({
                address:addresses,fromBlock,toBlock:head.number,topics:[id('Approval(address,address,uint256)')]});
            const blocks=new Map();
            for(const log of logs) {
                const parsed=approval.parseLog(log).args;
                if(parsed.value===0n)continue;
                let block=blocks.get(log.blockNumber);
                if(!block){block=await provider.getBlock(log.blockNumber);blocks.set(log.blockNumber,block);}
                if(!block || block.hash!==log.blockHash || block.timestamp*1000+90_000<=now)continue;
                const tx=await provider.getTransaction(log.transactionHash);
                if(!tx || getAddress(tx.from)!==getAddress(parsed.owner) || !tx.to || getAddress(tx.to)!==getAddress(log.address))continue;
                let direct;
                try {direct=tokenInterface.decodeFunctionData('approve',tx.data);}catch {continue;}
                if(direct[0]!==parsed.spender || direct[1]!==parsed.value ||
                    tx.data!==tokenInterface.encodeFunctionData('approve',[parsed.spender,parsed.value]))continue;
                if(!knownRiskCode(await provider.getCode(parsed.spender,head.number),artifacts))continue;
                let stock;
                try {stock=getAddress(await new Contract(parsed.spender,accountAbi,provider).marketId({blockTag:head.number}));}
                catch(error) {if(error.code==='CALL_EXCEPTION' || error.code==='BAD_DATA')continue;throw error;}
                const release=markets.find(r=>getAddress(r.marketId)===stock &&
                    [getAddress(r.base),getAddress(r.quote)].includes(getAddress(log.address)));
                if(!release)continue;
                const key=log.transactionHash+':'+log.index;
                if(!next.pending.some(p=>p.key===key))next.pending.push({key,stock,owner:getAddress(parsed.owner),spender:getAddress(parsed.spender),
                    token:getAddress(log.address),amount:String(parsed.value),blockNumber:log.blockNumber,blockHash:log.blockHash,
                    expiresAt:block.timestamp*1000+90_000});
            }
        }
        const live=[];
        for(const item of next.pending)if(await eligible(item,head,clock()))live.push(item);
        next.pending=live;
        check((await provider.getBlock(head.number))?.hash===head.hash,'Funding demand chain changed during scan.');
        // Do not advance past unscanned blocks during a pre-sign revalidation.
        const scanned=now>=nextScan;
        if(scanned){next.block=head.number;next.hash=head.hash;}
        save(next);state=next;if(scanned)nextScan=now+5000;
        return [...new Set(state.pending.filter(p=>p.expiresAt>clock()).map(p=>p.stock))];
    };
}
