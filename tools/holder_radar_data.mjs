import {readElysiumReference} from '../app/elysium-reference.js';
import {loadUsdcConversion} from '../app/usdc-conversion.js';
import {readFile} from 'node:fs/promises';
import {JsonRpcProvider, Contract, FetchRequest, keccak256} from '../app/vendor/ethers-6.17.0.js';
import {loadUnderlyingQuotes,seedUnderlyingQuotes} from '../app/underlying-quotes.js';
import {activePrivateMarkets} from '../app/private-market-config.js';
import {fallbackQuote} from './radar_quotes.mjs';
import {chainId as ELY_CHAIN_ID, rpcUrl as ELY_RPC_URL, requireDeploymentReady} from '../app/chain-config.js';

const abi = scoped => ['baseUsdFeed','quoteUsdFeed','baseMaxAge','quoteMaxAge','referencePrice'].map((name,i) =>
    'function '+name+'('+(scoped?'address':'')+') view returns ('+(i<2?'address':'uint256')+')');
const feedAbi = ['function decimals() view returns(uint8)',
    'function latestRoundData() view returns(uint80,int256,uint256,uint256,uint80)'];
const json = async file => JSON.parse(await readFile(new URL('../app/'+file,import.meta.url),'utf8'));

export async function createRadarData(options={}) {
    const local=options.local===true;
    if(!local)requireDeploymentReady();
    const [manifest,catalog] = await Promise.all([options.manifest??json('private-markets.json'),options.catalog??json('private-stock-catalog.json')]);
    const chain=local?manifest.chainId:ELY_CHAIN_ID;
    if(local && ![31337,31338].includes(chain))throw Error('Local Radar requires an isolated chain.');
    const markets = activePrivateMarkets(manifest,chain,local?null:catalog);
    seedUnderlyingQuotes(await json('underlying-quotes.json'));
    const connection = new FetchRequest(ELY_RPC_URL);
    connection.timeout = 8000;
    const provider = options.provider??new JsonRpcProvider(connection,undefined,{cacheTimeout:-1});
    const symbols = [...markets.keys()];
    let rows = [], updated = 0, pending;
    async function refresh() {
        try {
            seedUnderlyingQuotes(JSON.parse(await readFile(process.env.NEWLEAF_ELY_QUOTE_SNAPSHOT??'/var/lib/remo-public/underlying-quotes.json','utf8')));
        } catch(error) {
            if(error.code!=='ENOENT' && !(error instanceof SyntaxError))throw error;
        }
        const [quotes,block,network,conversion] = await Promise.all([
            (options.loadQuotes??loadUnderlyingQuotes)({headers:{'User-Agent':'Mozilla/5.0','Referer':'https://www.cnbc.com/'}}),
            provider.getBlock('latest'),provider.getNetwork(),(options.loadConversion??loadUsdcConversion)()
        ]);
        if (Number(network.chainId)!==chain || !block || Math.abs(Date.now()/1000-block.timestamp)>90) {
            throw Error('Current Elysium block unavailable.');
        }
        const next = [];
        const jobs = [...markets];
        await Promise.all(Array.from({length:4},async () => {
            while (jobs.length) {
                const [symbol,entry] = jobs.shift();
                const quote = local?quotes.quotes[symbol]:await fallbackQuote(symbol,quotes.quotes[symbol]);
                const row = {symbol,name:catalog.markets[symbol].name,underlying:quote?.price??null,
                    underlyingAsOf:quote?.asOf??null,underlyingSource:quote?.source??null,reference:null,referenceExpires:null,
                    spreadPct:null,available:false,reason:'Settlement reference unavailable'};
                try {
                    if(entry.referenceType==='hypercore-spot-v1') {
                        const reference=await readElysiumReference({provider,release:entry,chainId:chain});
                        row.referenceAsOf=reference.observedAt;
                        if(reference.priceMicros===undefined) { row.reason=reference.status; next.push(row); continue; }
                        row.reference=Number(reference.priceMicros)/1e6;
                        row.referenceExpires=reference.expires;
                        row.priceAvailable=true;
                        row.reason='USDC/USD conversion or current U.S. quote unavailable';
                        if(conversion && quote?.asOf>=Date.now()/1000-900 && quote.asOf<=Date.now()/1000+30) {
                            row.spreadPct=(row.reference*conversion.value/quote.price-1)*100;
                            row.spreadExpires=Math.min(conversion.expires,row.referenceExpires,quote.asOf+900);
                            row.available=true; row.reason=null;
                        } else row.spreadReason=conversion?'U.S. quote older than 15 minutes or unavailable':'USDC/USD conversion unavailable';
                        next.push(row); continue;
                    }
                    const at = {blockTag:block.number};
                    const market = new Contract(entry.market,abi(Boolean(entry.marketId)),provider);
                    const args = entry.marketId?[entry.marketId]:[];
                    const [code,price,stockFeed,cashFeed,stockAge,cashAge] = await Promise.all([
                        provider.getCode(entry.market,block.number),
                        ...['referencePrice','baseUsdFeed','quoteUsdFeed','baseMaxAge','quoteMaxAge'].map(key=>market[key](...args,at))
                    ]);
                    if (keccak256(code)!==entry.runtimeHash || price<=0n) throw Error('Invalid market reference');
                    const [stock,cash] = await Promise.all([stockFeed,cashFeed].map(async address=>{
                        const feed = new Contract(address,feedAbi,provider);
                        const [round,decimals] = await Promise.all([feed.latestRoundData(at),feed.decimals(at)]);
                        if (round[1]<=0n || round[3]===0n || round[4]<round[0] || round[3]>BigInt(block.timestamp)) {
                            throw Error('Invalid oracle round');
                        }
                        return {value:Number(round[1])/10**Number(decimals),updated:Number(round[3])};
                    }));
                    row.referenceExpires = Math.min(stock.updated+Number(stockAge),cash.updated+Number(cashAge),block.timestamp+60);
                    if (row.referenceExpires<=Date.now()/1000) throw Error('Expired reference');
                    row.reference = Number(price)/1e6;
                    row.referenceAsOf = block.timestamp;
                    if (quote && quote.asOf<=Date.now()/1000+30) {
                        row.spreadPct = (row.reference*cash.value/quote.price-1)*100;
                        row.available = quote.asOf>=Date.now()/1000-900;
                        row.reason = row.available?null:'U.S. quote older than 15 minutes';
                    } else row.reason = 'U.S. quote older than 15 minutes or unavailable';
                } catch { /* Preserve the quote and mark the missing reference explicitly. */ }
                next.push(row);
            }
        }));
        rows = next.sort((a,b)=>a.symbol.localeCompare(b.symbol));
        updated = Date.now()/1000;
        return {asOf:updated,rows};
    }
    return {
        symbols,
        async snapshot() {
            if (updated && Date.now()/1000-updated<25) return {asOf:updated,rows};
            pending ??= refresh().finally(()=>{ pending=undefined; });
            return pending;
        },
        close() { if(!options.provider)provider.destroy(); }
    };
}
