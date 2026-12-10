// Disposable loopback fixture for the Elysium desk. Never points at a public RPC.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createServer} from 'node:net';
import {spawn, execFile} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import {setTimeout as delay} from 'node:timers/promises';
import {ContractFactory, Interface, getAddress, keccak256, toQuantity} from '../app/vendor/ethers-6.17.0.js';
import {initPrivateOperator, startPrivateOperator} from './admission_private.mjs';

const protocol = fileURLToPath(new URL('../protocol/', import.meta.url));
const exec = promisify(execFile);
const chainId = 31337;
const referenceMaxAge = 60;

export async function waitForElysiumFixture(probe, description, timeout = 4000) {
    const deadline = performance.now() + timeout;
    do {
        const value = await probe();
        if (value) return value;
        await delay(30);
    } while (performance.now() < deadline);
    throw Error('Timed out waiting for ' + description + '.');
}

async function loopbackPort() {
    const server = createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const {port} = server.address();
    await new Promise(resolve => server.close(resolve));
    return port;
}

export async function setupElysiumVenue(t, {stockDecimals = 18} = {}) {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'folio-elysium-desk-'));
    let anvil, exited, service, closePromise;
    function close() {
        closePromise ??= (async () => {
            try {
                if (service) await service.close();
            } finally {
                if (anvil) {
                    anvil.kill();
                    await exited;
                }
                await fs.rm(tmp, {recursive:true, force:true});
            }
        })();
        return closePromise;
    }
    t?.after(close);
    try {
        await exec('forge', ['build','--offline','src/ElysiumReferenceReceiver.sol','src/ElysiumStockHub.sol',
            'src/ElysiumStockRiskAccount.sol','test/ElysiumStockHub.t.sol'], {cwd:protocol, timeout:25_000});
        const port = await loopbackPort();
        const rpcUrl = 'http://127.0.0.1:' + port;
        let launchError;
        anvil = spawn('anvil', ['--host','127.0.0.1','--port',String(port),'--chain-id',String(chainId),
            '--mnemonic-random','--silent'], {stdio:'ignore'});
        anvil.once('error', error => { launchError = error; });
        exited = new Promise(resolve => anvil.once('close', resolve));

        async function rpc(method, params = []) {
            const response = await fetch(rpcUrl, {method:'POST', redirect:'error', signal:AbortSignal.timeout(1500),
                headers:{'content-type':'application/json'}, body:JSON.stringify({jsonrpc:'2.0', id:1, method, params})});
            if (!response.ok) throw Error('Anvil HTTP status ' + response.status);
            const reply = await response.json();
            if (reply.error) throw Object.assign(Error(method + ': ' + reply.error.message), {revertData:reply.error.data});
            if (!Object.hasOwn(reply, 'result')) throw Error(method + ' omitted its result.');
            return reply.result;
        }

        await waitForElysiumFixture(async () => {
            if (launchError) throw launchError;
            if (anvil.exitCode !== null) throw Error('Anvil exited during fixture startup.');
            try { return await rpc('eth_chainId') === toQuantity(chainId); }
            catch { return false; }
        }, 'loopback Anvil chain 31337');
        const accounts = (await rpc('eth_accounts')).map(getAddress);
        const [owner, seller, sponsor] = accounts;
        const [, , , fixtureRelay, parentStock, parentCash] = accounts;

        async function send(from, data, to) {
            const hash = await rpc('eth_sendTransaction', [{from, data, gas:'0xb71b00', ...(to ? {to} : {})}]);
            return waitForElysiumFixture(() => rpc('eth_getTransactionReceipt', [hash]), 'local transaction receipt', 1000);
        }

        function requireSuccess(receipt, operation) {
            if (receipt.status !== '0x1') throw Error(operation + ' reverted in the local fixture.');
            return receipt;
        }

        async function deploy(name, source, args = []) {
            const artifact = JSON.parse(await fs.readFile(path.join(protocol, 'out', source, name + '.json'), 'utf8'));
            const factory = new ContractFactory(artifact.abi, artifact.bytecode.object);
            const {data} = await factory.getDeployTransaction(...args);
            const receipt = requireSuccess(await send(owner, data), name + ' deployment');
            const address = getAddress(receipt.contractAddress);
            const abi = new Interface(artifact.abi);
            return {
                address, abi, block:Number(receipt.blockNumber),tx:receipt.transactionHash,
                async runtimeHash() { return keccak256(await rpc('eth_getCode', [address, 'latest'])); },
                async read(method, args = []) {
                    const result = await rpc('eth_call', [{to:address, data:abi.encodeFunctionData(method, args)}, 'latest']);
                    return abi.decodeFunctionResult(method, result);
                },
                async write(method, args = [], from = owner) {
                    const result = await send(from, abi.encodeFunctionData(method, args), address);
                    return requireSuccess(result, name + '.' + method);
                }
            };
        }

        const gateway = await deploy('BridgeGatewayFixture', 'ElysiumBridgedAssets.t.sol');
        const implementation = await deploy('BridgeImplementationFixture', 'ElysiumBridgedAssets.t.sol');
        const beacon = await deploy('BridgeBeaconFixture', 'ElysiumBridgedAssets.t.sol', [implementation.address]);
        const bridge = [gateway.address, await gateway.runtimeHash(), beacon.address, implementation.address,
            await implementation.runtimeHash()];
        async function asset(parent, decimals) {
            const token = await deploy('ElysiumMarketTokenFixture', 'ElysiumStockHub.t.sol', [parent, gateway.address, decimals]);
            await gateway.write('set', [parent, token.address]);
            return {token, profile:[token.address, parent, await token.runtimeHash(), decimals]};
        }
        const stock = await asset(parentStock, stockDecimals);
        const cash = await asset(parentCash, 6);
        const marketId = stock.token.address;
        const receiver = await deploy('ElysiumReferenceReceiver', 'ElysiumReferenceReceiver.sol', [
            fixtureRelay, cash.token.address, chainId, referenceMaxAge, [marketId]
        ]);
        const [sourceAlias] = await receiver.read('sourceAlias');
        let sequence = 0;
        const head = () => rpc('eth_getBlockByNumber', ['latest', false]);

        async function publishReference(priceMicros = 100_000_000n) {
            const observedAt = BigInt((await head()).timestamp);
            const next = sequence + 1;
            // Model the Inbox sender alias on this disposable Anvil. This creates no cross-chain delivery.
            await rpc('anvil_setBalance', [sourceAlias, toQuantity(10n ** 18n)]);
            await rpc('anvil_impersonateAccount', [sourceAlias]);
            try {
                await receiver.write('receivePrices', [999, chainId, cash.token.address, next, observedAt, next,
                    [marketId], [priceMicros]], sourceAlias);
                sequence = next;
                return {priceMicros, observedAt, sequence};
            } finally {
                await rpc('anvil_stopImpersonatingAccount', [sourceAlias]);
            }
        }

        const stateDir = path.join(tmp, 'operator');
        const {operator, certificate:certPath} = initPrivateOperator(stateDir);
        const certificate = await fs.readFile(certPath, 'utf8');
        const hub = await deploy('ElysiumStockHub', 'ElysiumStockHub.sol', [
            bridge, cash.profile, receiver.address, referenceMaxAge, [[stock.profile, operator]]
        ]);
        const firstReference = await publishReference();
        const market = hub.address;
        const runtimeHash = await hub.runtimeHash();
        const release = {chainId, market, marketId, block:hub.block,tx:hub.tx,operator, runtimeHash, base:marketId, quote:cash.token.address,
            certificate, referenceType:'hypercore-spot-v1', referenceRelay:fixtureRelay, referenceOracle:receiver.address, referenceMaxAge};
        const spool = path.join(tmp, 'sponsor');
        for (const directory of [spool, path.join(spool, 'jobs'), path.join(spool, 'results')])
            await fs.mkdir(directory, {mode:0o700});
        const referenceDemandDir=path.join(tmp,'reference-demand');
        await fs.mkdir(referenceDemandDir,{mode:0o700});
        service = await startPrivateOperator({stateDir, local:release, rpc:rpcUrl, privateSpool:spool,referenceDemandDir,
            holderConfigPath:path.join(tmp, 'no-holder-binding.json')});
        const manifest = {...release, operatorUrl:service.url};
        const local = path.join(tmp, 'private-markets.json');
        await fs.writeFile(local, JSON.stringify({chainId, markets:{NVDA:manifest}}), {mode:0o600});

        return {
            tmp, local, manifest, rpc, rpcUrl, send, deploy, head, close, accounts, owner, seller, sponsor, operator,
            market, marketId, hub, stock:stock.token, cash:cash.token, receiver, sourceAlias, spool, referenceDemandDir,referenceMaxAge,
            firstReference, publishReference,
            write:(method, args, from) => hub.write(method, [marketId, ...args], from)
        };
    } catch (error) {
        await close();
        throw error;
    }
}
