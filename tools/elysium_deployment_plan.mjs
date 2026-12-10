// Prepares unsigned CREATE inputs. This program has no signer or transaction submission method.
import fs from 'node:fs/promises';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify, parseArgs} from 'node:util';
import {ContractFactory, ZeroAddress, getAddress, getCreateAddress, keccak256, toBeHex} from '../app/vendor/ethers-6.17.0.js';
import {childChainId, parentChainId, referenceMaxAge, maxDeliveryDelay, root, profilePath,
    inspectElysiumReference, referenceRpcs, writeVerificationJson} from './elysium_reference_preflight.mjs';

const exec = promisify(execFile);
const protocol = path.join(root, 'protocol');
const planPath = path.join(root, 'output/verification/elysium-deployment-plan.json');
const sourceAliasOffset = BigInt('0x1111000000000000000000000000000000001111');
const addressSpace = 1n << 160n;
const contractNames = ['HyperCorePriceRelay', 'ElysiumReferenceReceiver', 'ElysiumStockHub'];
const bytecodePattern = /^0x(?:[0-9a-f]{2})+$/i;
const quantityPattern = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;

function ensure(ok, message) {
    if (!ok) throw Error(message);
}

function publicAddress(value, label) {
    ensure(typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value), 'Supply a public Ethereum address for ' + label + '.');
    const address = getAddress(value);
    ensure(address !== ZeroAddress, label + ' cannot be the zero address.');
    return address;
}

function nonceValue(raw) {
    ensure(quantityPattern.test(raw), 'Invalid RPC nonce quantity.');
    const nonce = BigInt(raw);
    ensure(nonce < (1n << 64n) - 1n, 'Sender nonce exceeds the deployment range.');
    return nonce;
}

async function assertEmpty(rpc, address, chainId) {
    const [code, nonce] = await Promise.all([
        rpc('eth_getCode', [address, 'latest']), rpc('eth_getTransactionCount', [address, 'latest'])
    ]);
    ensure(code === '0x' && nonceValue(nonce) === 0n,
        'Predicted address ' + address + ' on chain ' + chainId + ' is already occupied.');
}

async function accountNonce(rpc, address, chainId) {
    const [observedChain, code, latest, pending] = await Promise.all([
        rpc('eth_chainId'), rpc('eth_getCode', [address, 'latest']),
        rpc('eth_getTransactionCount', [address, 'latest']), rpc('eth_getTransactionCount', [address, 'pending'])
    ]);
    ensure(quantityPattern.test(observedChain) && BigInt(observedChain) === BigInt(chainId),
        'Unexpected chain ID while reading deployment nonce.');
    ensure(code === '0x', 'The planner expects direct CREATE from a deployer without runtime code on chain ' + chainId + '.');
    const confirmed = nonceValue(latest), next = nonceValue(pending);
    ensure(confirmed === next, 'Resolve pending deployer transactions on chain ' + chainId + ' before predicting addresses.');
    return next;
}

export async function buildDeploymentArtifacts() {
    await exec('forge', ['build','--offline', ...contractNames.map(name => 'src/' + name + '.sol')],
        {cwd:protocol, timeout:30_000});
    return Object.fromEntries(await Promise.all(contractNames.map(async name => {
        const source = path.join(protocol, 'out', name + '.sol', name + '.json');
        return [name, JSON.parse(await fs.readFile(source, 'utf8'))];
    })));
}

async function unsignedCreate(name, chainId, from, nonce, constructorArgs, artifacts) {
    const artifact = artifacts[name];
    ensure(bytecodePattern.test(artifact?.bytecode?.object), 'Compiled init code is unavailable for ' + name + '.');
    const factory = new ContractFactory(artifact.abi, artifact.bytecode.object);
    const {data} = await factory.getDeployTransaction(...constructorArgs);
    ensure(bytecodePattern.test(data) && (data.length-2)/2 <= 49_152, 'Invalid CREATE payload for ' + name + '.');
    return {
        contract:name, chainId, expectedAddress:getCreateAddress({from, nonce}), constructorArgs,
        initCodeHash:keccak256(data), unsigned:{chainId, from, nonce:String(nonce), to:null, value:'0x0', data}
    };
}

function assetInput({token, parentAsset, runtimeHash, decimals}) {
    return {token, parentAsset, runtimeHash, decimals};
}

export async function createElysiumDeploymentPlan({profile, deployer, operator, operators, parentRpc, childRpc, artifacts}) {
    const owner = publicAddress(deployer, 'the deployment sender');
    const settlementOperator = operator === undefined ? null : publicAddress(operator, 'the settlement operator');
    ensure(!operators || operator===undefined,'Choose one shared operator or a stock-specific operator map.');
    if(operators)ensure(Object.keys(operators).length===profile.stocks.length && profile.stocks.every(s=>Object.hasOwn(operators,s.symbol)),'Supply exactly one operator per configured stock.');
    const perStock=Object.fromEntries(profile.stocks.map(s=>[s.symbol,operators?publicAddress(operators[s.symbol],s.symbol+' operator'):settlementOperator]));
    const operatorsReady=Object.values(perStock).every(Boolean);
    ensure(profile?.format === 'folio-elysium-reference-profile-v1' && profile.status === 'verified-read-only' &&
        profile.source.chainId === parentChainId && profile.target.chainId === childChainId &&
        profile.reference.referenceMaxAge === referenceMaxAge && profile.reference.maxDeliveryDelay === maxDeliveryDelay,
    'Generate a verified Elysium reference profile first.');
    const [sourceNonce, targetNonce] = await Promise.all([
        accountNonce(parentRpc, owner, parentChainId), accountNonce(childRpc, owner, childChainId)
    ]);
    ensure(targetNonce + 1n < (1n << 64n) - 1n, 'Elysium sender has insufficient nonce capacity for both CREATEs.');
    const relayAddress = getCreateAddress({from:owner, nonce:sourceNonce});
    const receiverAddress = getCreateAddress({from:owner, nonce:targetNonce});
    const hubAddress = getCreateAddress({from:owner, nonce:targetNonce+1n});
    await Promise.all([
        assertEmpty(parentRpc, relayAddress, parentChainId), assertEmpty(childRpc, receiverAddress, childChainId),
        assertEmpty(childRpc, hubAddress, childChainId)
    ]);
    const alias = getAddress(toBeHex((BigInt(relayAddress) + sourceAliasOffset) % addressSpace, 20));
    const childQuote = profile.cash.token;
    const relayMarkets = profile.stocks.map(({asset, spot}) =>
        [asset.parentAsset, asset.token, spot.marketIndex, spot.tokenIndex, spot.sizeDecimals]);
    const assetList = profile.stocks.map(({asset}) => asset.token);
    artifacts ??= await buildDeploymentArtifacts();
    const [receiver, relay] = await Promise.all([
        unsignedCreate('ElysiumReferenceReceiver', childChainId, owner, targetNonce,
            [relayAddress, childQuote, childChainId, maxDeliveryDelay, assetList], artifacts),
        unsignedCreate('HyperCorePriceRelay', parentChainId, owner, sourceNonce,
            [profile.parentBridge.inbox.address, receiverAddress, childQuote, profile.parentBridge.gateway.address,
                profile.parentBridge.coreDepositWallet.address, relayMarkets], artifacts)
    ]);
    const hub = operatorsReady
        ? await unsignedCreate('ElysiumStockHub', childChainId, owner, targetNonce+1n,
            [profile.bridgeProfile, assetInput(profile.cash), receiverAddress, referenceMaxAge,
                profile.stocks.map(({asset,symbol}) => [assetInput(asset), perStock[symbol]])], artifacts)
        : {contract:'ElysiumStockHub', chainId:childChainId, expectedAddress:hubAddress,
            status:'missing-operator', requiredInput:'--operator PUBLIC_ADDRESS'};
    const [latestSourceNonce, latestTargetNonce] = await Promise.all([
        parentRpc('eth_getTransactionCount', [owner, 'pending']),
        childRpc('eth_getTransactionCount', [owner, 'pending'])
    ]);
    ensure(nonceValue(latestSourceNonce) === sourceNonce && nonceValue(latestTargetNonce) === targetNonce,
        'Deployer nonce changed during plan preparation. Regenerate the plan.');

    return {
        format:'folio-elysium-unsigned-create-plan-v1', status:operatorsReady ? 'unsigned' : 'missing-operator',
        deploymentReady:false, createdAt:new Date().toISOString(), profileCheckedAt:profile.verifiedAt,
        deployer:owner, operator:settlementOperator, operators:perStock, expectedReceiverAlias:alias,
        source:{chainId:parentChainId, block:profile.source.block, blockHash:profile.source.blockHash, nonce:String(sourceNonce)},
        target:{chainId:childChainId, block:profile.target.block, blockHash:profile.target.blockHash,
            receiverNonce:String(targetNonce), hubNonce:String(targetNonce+1n)},
        configuration:{referenceMaxAge, maxDeliveryDelay},
        deployments:[receiver, relay, hub],
        review:[
            'The CREATE addresses require these exact sender nonces and constructor arguments.',
            'The expected order is Elysium receiver, HyperEVM relay, Elysium hub. Verify each resulting address and runtime.',
            'Route the 18-market relay CREATE through HyperEVM big blocks. Its gas exceeds the small-block limit.',
            'Review the public deployment address and separate Elysium operator identity before signing.',
            'Measure live canonical Inbox delivery against the freshness window before admitting private orders.',
            'These instructions contain unsigned zero-value CREATE data. Fees and sender authorization require separate review.'
        ]
    };
}

async function main() {
    const {values} = parseArgs({options:{deployer:{type:'string'}, operator:{type:'string'},operators:{type:'string'}}});
    if (values.deployer === undefined) {
        ensure(values.operator === undefined && values.operators===undefined, 'Operator options require --deployer.');
        try { await fs.access(profilePath); } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            await writeVerificationJson(profilePath, await inspectElysiumReference());
        }
        console.log('Deployment planning requires --deployer PUBLIC_ADDRESS. The hub also requires --operator PUBLIC_ADDRESS.');
        console.log('Read-only configuration report: ' + profilePath);
        process.exitCode = 2;
        return;
    }
    const deployer = publicAddress(values.deployer, 'the deployment sender');
    const operator = values.operator === undefined ? undefined : publicAddress(values.operator, 'the settlement operator');
    const operators=values.operators?JSON.parse(await fs.readFile(values.operators,'utf8')):undefined;
    const rpc = referenceRpcs();
    const profile = await inspectElysiumReference(rpc);
    await writeVerificationJson(profilePath, profile);
    const plan = await createElysiumDeploymentPlan({profile, deployer, operator, operators, ...rpc});
    await writeVerificationJson(planPath, plan);
    console.log('Unsigned deployment plan: ' + planPath);
    if (!operator && !operators) console.log('Hub creation data requires --operator PUBLIC_ADDRESS or --operators JSON_FILE.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
