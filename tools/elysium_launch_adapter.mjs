import {chainId} from '../app/chain-config.js';

export const elysLaunchEvent = 'event Launched(address indexed token,address indexed creator,bytes32 indexed poolId,string imageURI,uint256 firstBuy)';

// The first factory is documented at https://dev.elys.run/docs. Each successor was
// deployed by the same account, initialized to the same owner, and observed
// emitting this event in a successful direct launch on chain 99901.
const deployments = [
    ['0x8ea209f59c6dcd8b4160958f2d4fc46089e6af5e', 874334,
        '0x7d08f8fac65c00298788c3abf49fb62533a1d5a0703de4fc681b0b5b67f5a979'],
    ['0xe545263c0ec9e72b3e493c636ad0290130e17e77', 2487619,
        '0x049aefd389ee8f6f8b191ad49db74ea2166ad0dc8d4be86766e6bc8c8c19f79b'],
    ['0xaba343d5f73937bcf52415d4054635d768d60d11', 3355418,
        '0xbb5daabb22b342dd89e46a8589cc3a47af0e71fe042215f3d8cfc15cfff551b0'],
    ['0x774bf5897da16d86cf0ce784020f49ac7c755ac1', 4221496,
        '0x04fcf7855b048628bed156c3f16cae8a19022a160b486f0091fd72e0676453f1']
];

export function createElysLaunchAdapter(issuer, fromBlock) {
    return {status:'verified', chainId, issuer, fromBlock, decimals:18,
        totalSupply:'1000000000', factories:deployments.map(([address, firstBlock, codeHash]) => ({
            address, firstBlock, codeHash, eventAbi:elysLaunchEvent, tokenField:'token', creatorField:'creator'
        }))};
}
