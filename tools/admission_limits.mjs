// Shared across the stock operators in one process. Proxy headers are never trusted.
export const admissionLimits=Object.freeze({
    requestsPerSecond:120,requestBurst:240,maxActiveRequests:64,
    challengePerSecond:40,challengeBurst:80,orderPerSecond:60,orderBurst:120,
    statusPerSecond:90,statusBurst:180,principalPerSecond:4,principalBurst:64,
    statusReservePerSecond:20,statusReserveBurst:40,reservedStatusRequests:8,
    maxPrincipals:4096,rejectionCacheEntries:256,rejectionTtlMs:3_600_000,
    durableRejections:512,maxPendingOrders:1024,maxPrincipalPendingOrders:64,
    maxDatabaseBytes:64*1024*1024,settlementReserveBytes:8*1024*1024,minFreeBytes:128*1024*1024
});

function bucket(rate,burst,clock) {
    if(!Number.isFinite(rate) || rate<=0 || !Number.isInteger(burst) || burst<1)throw Error('Invalid admission rate budget.');
    let tokens=burst,at=clock();
    function refill() {
        const now=clock();tokens=Math.min(burst,tokens+Math.max(0,now-at)*rate/1000);at=Math.max(at,now);
    }
    const consume=()=>{refill();if(tokens<1)return false;tokens--;return true;};
    consume.available=()=>{refill();return tokens>=1;};
    return consume;
}

export function createAdmissionGuard(options={},clock=Date.now) {
    const limits={...admissionLimits,...options};
    for(const field of ['maxActiveRequests','maxPrincipals','rejectionCacheEntries','durableRejections','maxPendingOrders','maxPrincipalPendingOrders'])
        if(!Number.isInteger(limits[field]) || limits[field]<1)throw Error('Invalid admission limit: '+field);
    const all=bucket(limits.requestsPerSecond,limits.requestBurst,clock),principals=new Map();
    const statusReserve=bucket(limits.statusReservePerSecond,limits.statusReserveBurst,clock);
    const routes=new Map(['challenge','order','status'].map(route=>[route,
        bucket(limits[route+'PerSecond'],limits[route+'Burst'],clock)]));
    let active=0,intake=0;
    return {
        limits,
        enter(route) {
            const status=route==='status',reserved=Math.min(limits.reservedStatusRequests,limits.maxActiveRequests-1);
            if(active>=limits.maxActiveRequests || (!status && intake>=limits.maxActiveRequests-reserved) || !routes.get(route)?.available())return null;
            const global=all.available()?all:status && statusReserve.available()?statusReserve:null;
            if(!global)return null;
            global();routes.get(route)();active++;if(!status)intake++;let released=false;
            return ()=>{if(!released){released=true;active--;if(!status)intake--;}};
        },
        principal(key) {
            let consume=principals.get(key);
            if(consume){principals.delete(key);principals.set(key,consume);}
            else {
                if(principals.size>=limits.maxPrincipals)principals.delete(principals.keys().next().value);
                consume=bucket(limits.principalPerSecond,limits.principalBurst,clock);principals.set(key,consume);
            }
            return consume();
        },
        get active(){return active;},get trackedPrincipals(){return principals.size;}
    };
}

export function createRejectionCache(limit,ttlMs,clock=Date.now) {
    if(!Number.isInteger(limit) || limit<1 || !Number.isFinite(ttlMs) || ttlMs<=0)throw Error('Invalid rejection cache limit.');
    const cache=new Map();
    return {
        get(key) {
            const item=cache.get(key);
            if(!item)return;
            if(item.expires<=clock()){cache.delete(key);return;}
            return item.receipt;
        },
        set(key,receipt) {
            cache.delete(key);
            while(cache.size>=limit)cache.delete(cache.keys().next().value);
            cache.set(key,{receipt,expires:clock()+ttlMs});
        },
        get size(){return cache.size;}
    };
}

export const sharedAdmissionGuard=createAdmissionGuard();
