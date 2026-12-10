export function yahooQuote(payload,symbol,now=Date.now()/1000) {
    const meta=payload?.chart?.result?.[0]?.meta;
    if (payload?.chart?.error || meta?.symbol!==symbol || meta.currency!=='USD'
        || !Number.isFinite(meta.regularMarketPrice) || meta.regularMarketPrice<=0
        || !Number.isSafeInteger(meta.regularMarketTime) || meta.regularMarketTime<=0
        || meta.regularMarketTime>now+30) return null;
    return {price:meta.regularMarketPrice,asOf:meta.regularMarketTime,source:'Yahoo Finance'};
}

export async function fallbackQuote(symbol,current) {
    if (current?.asOf>=Date.now()/1000-900) return current;
    try {
        const url='https://query1.finance.yahoo.com/v8/finance/chart/'+encodeURIComponent(symbol)+'?interval=1m&range=1d';
        const response=await fetch(url,{headers:{'User-Agent':'Mozilla/5.0'},signal:AbortSignal.timeout(6000)});
        if (!response.ok) return current;
        const quote=yahooQuote(await response.json(),symbol);
        return quote && quote.asOf>(current?.asOf??0)?quote:current;
    } catch { return current; }
}
