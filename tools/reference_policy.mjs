import {Interface} from '../app/vendor/ethers-6.17.0.js';

const abi=new Interface([
    'function referenceDetails(address stock) view returns(uint256 priceMicros,uint64 sourceTimestamp,uint64 sequence)',
    'error OracleUnavailable()'
]);
const unavailable=abi.getError('OracleUnavailable').selector;

export function isReferenceUnavailable(error) {
    return typeof error?.revertData==='string' && error.revertData.toLowerCase()===unavailable;
}

export async function referenceUnavailable({market,marketId,rpc,referenceType},head) {
    if (referenceType!=='hypercore-spot-v1' || !marketId) return false;
    const call={to:market,data:abi.encodeFunctionData('referenceDetails',[marketId])};
    try {
        const result=await rpc('eth_call',[call,head.number]);
        abi.decodeFunctionResult('referenceDetails',result);
        return false;
    } catch(error) {
        if (isReferenceUnavailable(error)) return true;
        throw error;
    }
}
