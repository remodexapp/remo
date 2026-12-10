// Publish actual validated research quotes for browsers that cannot reach the upstream origin.
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {loadUnderlyingQuotes,seedUnderlyingQuotes,capturedUnderlyingRows,yahooChartQuote} from '../app/underlying-quotes.js';

async function fetchYahooRows(symbols) {
  const rows = [];
  let next = 0;
  async function worker() {
    while (next < symbols.length) {
      const symbol = symbols[next++];
      const url = new URL('https://query1.finance.yahoo.com/v8/finance/chart/' + encodeURIComponent(symbol));
      url.search = new URLSearchParams({interval:'1m',range:'1d',includePrePost:'true'});
      try {
        const response = await fetch(url,{headers:{'User-Agent':'Mozilla/5.0'},redirect:'error',signal:AbortSignal.timeout(5000)});
        const row = response.ok && yahooChartQuote(await response.json(),symbol);
        if (row) rows.push(row);
      } catch {}
    }
  }
  await Promise.all(Array.from({length:Math.min(4,symbols.length)},worker));
  return rows;
}

export async function publishQuoteSnapshot(file){
  try {seedUnderlyingQuotes(JSON.parse(await fs.readFile(file,'utf8')))}
  catch(error){if(error.code!=='ENOENT')throw error}
  const result=await loadUnderlyingQuotes({headers:{'User-Agent':'Mozilla/5.0','Referer':'https://www.cnbc.com/'},
    fallback:fetchYahooRows});
  const rows=capturedUnderlyingRows();
  if(!rows.length)return {status:'unavailable',published:false};
  const tmp=file+'.'+randomUUID()+'.tmp';
  try {
    await fs.writeFile(tmp,JSON.stringify(rows)+'\n',{flag:'wx',mode:0o644});
    await fs.rename(tmp,file);
  } finally {await fs.rm(tmp,{force:true})}
  return {status:result.status,published:true,symbols:rows.map(row=>row.symbol)};
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const file=process.argv[2]??'/var/lib/remo-public/underlying-quotes.json';
  if(process.argv.length>3)throw Error('Use elysium_quote_snapshot.mjs [PUBLIC_SNAPSHOT_FILE].');
  console.log(JSON.stringify(await publishQuoteSnapshot(file)));
}
