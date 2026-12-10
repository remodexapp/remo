// Simulates CREATE using pinned live state. Placeholder peers are used only within eth_call.
import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {ContractFactory, ZeroAddress, keccak256} from '../app/vendor/ethers-6.17.0.js';
import {childChainId, parentChainId, maxDeliveryDelay, referenceMaxAge, root, profilePath, referenceRpcs,
    writeVerificationJson} from './elysium_reference_preflight.mjs';
import {buildDeploymentArtifacts} from './elysium_deployment_plan.mjs';

const simulationPeer = '0x000000000000000000000000000000000000dEaD';
const simulationOperator = '0x000000000000000000000000000000000000bEEF';
const bytes = /^0x(?:[a-f0-9]{2})+$/i;

async function simulate(rpc, name, snapshot, args, artifacts, override) {
    const [chain, pinned] = await Promise.all([
        rpc('eth_chainId'), rpc('eth_getBlockByNumber', [snapshot.blockTag, false])
    ]);
    if (BigInt(chain) !== BigInt(snapshot.chainId) || pinned?.hash !== snapshot.blockHash)
        throw Error('Reference block changed on chain ' + snapshot.chainId + '.');
    const artifact = artifacts[name];
    const factory = new ContractFactory(artifact.abi, artifact.bytecode.object);
    const {data} = await factory.getDeployTransaction(...args);
    const transaction = {from:ZeroAddress, data};
    const call = [{...transaction, gas:'0x989680'}, snapshot.blockTag];
    if (override) call.push(override);
    const runtime = await rpc('eth_call', call);
    if (!bytes.test(runtime) || runtime.length !== artifact.deployedBytecode.object.length)
        throw Error('Simulated CREATE did not return the expected runtime length.');
    const compiled = Buffer.from(artifact.deployedBytecode.object.slice(2), 'hex');
    const simulated = Buffer.from(runtime.slice(2), 'hex');
    for (const {start, length} of Object.values(artifact.deployedBytecode.immutableReferences).flat()) {
        compiled.copy(simulated, start, start, start+length);
    }
    if (!compiled.equals(simulated)) throw Error('Simulated runtime differs from compiled bytecode outside immutable slots.');
    const gas = name === 'HyperCorePriceRelay' ? await readRelayGas(rpc, transaction, pinned) : undefined;
    return {runtime, summary:{status:'simulated', contract:name, chainId:snapshot.chainId, block:snapshot.block, blockHash:snapshot.blockHash,
        simulatedInitCodeHash:keccak256(data), simulatedRuntimeHash:keccak256(runtime),
        runtimeBytes:(runtime.length-2)/2, initCodeBytes:(data.length-2)/2, compiledRuntimeMatched:true,
        ...(gas ? {gas} : {})}};
}

async function readRelayGas(rpc, transaction, pinned) {
    try {
        const estimatedGas=Number(BigInt(await rpc('eth_estimateGas', [transaction])));
        const pinnedBlockGasLimit=Number(BigInt(pinned.gasLimit));
        return {status:'estimated', estimatedGas, pinnedBlockGasLimit, smallBlockGasLimit:3_000_000,
            requiresBigBlocks:estimatedGas>3_000_000, blockTag:'RPC default head'};
    } catch (error) { return {status:'unverified', reason:error.message}; }
}

export async function inspectDeploymentConstructors(profile, {parentRpc, childRpc} = referenceRpcs()) {
    if (profile.status !== 'verified-read-only' || profile.source.chainId !== parentChainId ||
        profile.target.chainId !== childChainId || profile.reference.maxDeliveryDelay !== maxDeliveryDelay ||
        profile.reference.referenceMaxAge !== referenceMaxAge)
        throw Error('A verified Elysium reference profile is required.');
    const artifacts = await buildDeploymentArtifacts();
    const {source, target, parentBridge, cash, stocks, bridgeProfile} = profile;
    const checked = async (name, chain, rpc, args, override) => {
        try { return await simulate(rpc, name, chain, args, artifacts, override); }
        catch (error) {
            return {summary:{status:'unverified', contract:name, chainId:chain.chainId, block:chain.block, reason:error.message}};
        }
    };
    const [relay, receiver] = await Promise.all([
        checked('HyperCorePriceRelay', source, parentRpc,
            [parentBridge.inbox.address, simulationPeer, cash.token, parentBridge.gateway.address,
                parentBridge.coreDepositWallet.address, stocks.map(({asset, spot}) =>
                    [asset.parentAsset, asset.token, spot.marketIndex, spot.tokenIndex, spot.sizeDecimals])]),
        checked('ElysiumReferenceReceiver', target, childRpc,
            [simulationPeer, cash.token, childChainId, maxDeliveryDelay, stocks.map(({asset}) => asset.token)])
    ]);
    const hub = receiver.runtime
        ? await checked('ElysiumStockHub', target, childRpc,
            [bridgeProfile, cash, simulationPeer, referenceMaxAge, stocks.map(({asset}) => [asset, simulationOperator])],
            {[simulationPeer]:{code:receiver.runtime}})
        : {summary:{status:'unverified', contract:'ElysiumStockHub', chainId:target.chainId, block:target.block,
            reason:'Receiver runtime simulation is required for the Hub state override.'}};
    return {format:'folio-elysium-constructor-check-v1', simulationPeer, simulationOperator, stockCount:stocks.length,
        mode:'read-only eth_call CREATE simulation', deploymentReady:false, checks:[relay.summary, receiver.summary,
            {...hub.summary, referenceScope:'Receiver runtime is supplied only as an ephemeral eth_call state override.'}]};
}

async function main() {
    if (process.argv.length !== 2) throw Error('The constructor simulation takes no arguments.');
    const profile = JSON.parse(await fs.readFile(profilePath, 'utf8'));
    const report = await inspectDeploymentConstructors(profile);
    const output = path.join(root, 'output/verification/elysium-constructor-check.json');
    await writeVerificationJson(output, report);
    console.log(output);
    for (const check of report.checks)
        console.log(check.contract + ': ' + (check.reason ?? 'simulated runtime ' + check.simulatedRuntimeHash));
    if (report.checks.some(({status}) => status !== 'simulated')) process.exitCode = 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
    main().catch(error => { console.error(error.message); process.exitCode = 1; });
