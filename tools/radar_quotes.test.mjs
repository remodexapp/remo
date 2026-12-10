import test from 'node:test';
import assert from 'node:assert/strict';
import {yahooQuote} from './radar_quotes.mjs';

test('fallback quotes retain their source and reject mismatched, non-USD, future or malformed observations',()=>{
    const meta={symbol:'NVDA',currency:'USD',regularMarketTime:1000,regularMarketPrice:140};
    const result=m=>({chart:{result:[{meta:m}],error:null}});
    assert.deepEqual(yahooQuote(result(meta),'NVDA',1000),{price:140,asOf:1000,source:'Yahoo Finance'});
    for (const bad of [{symbol:'AAPL'},{currency:'EUR'},{regularMarketTime:1031},{regularMarketPrice:0},{regularMarketPrice:'140'}]) {
        assert.equal(yahooQuote(result({...meta,...bad}),'NVDA',1000),null);
    }
    assert.equal(yahooQuote({chart:{error:{code:'Not Found'}}},'NVDA',1000),null);
});
