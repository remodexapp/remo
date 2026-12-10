// All operations run under the existing session-directory SQLite lock, including signing.
import {uint64} from './session_state.mjs';

const day=86400, grace=300;
const now=()=>Math.floor(Date.now()/1000);
export const dailySchema=`
    CREATE TABLE IF NOT EXISTS daily_strategies (
        id TEXT PRIMARY KEY, version TEXT NOT NULL, side TEXT NOT NULL, lots TEXT NOT NULL,
        limitPriceMicros TEXT NOT NULL, startAt INTEGER NOT NULL, days INTEGER NOT NULL,
        state TEXT NOT NULL, reason TEXT);
    CREATE TABLE IF NOT EXISTS daily_slots (
        strategy TEXT NOT NULL, slot INTEGER NOT NULL, scheduledAt INTEGER NOT NULL, requestId TEXT UNIQUE NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', reason TEXT, PRIMARY KEY(strategy,slot));
    CREATE INDEX IF NOT EXISTS daily_pending ON daily_slots(scheduledAt) WHERE state='pending';`;
const pending="state='pending'";
function requireStrategy(ok,message) {
    if(!ok) throw Object.assign(new Error(message),{code:'INVALID_STRATEGY'});
}
function transaction(db,fn) {
    db.exec('BEGIN IMMEDIATE');
    try {const result=fn();db.exec('COMMIT');return result;}
    catch(error) {db.exec('ROLLBACK');throw error;}
}
const dueQuery=`SELECT d.*,s.slot,s.requestId,s.scheduledAt FROM daily_slots s JOIN daily_strategies d ON s.strategy=d.id
    WHERE d.state IN ('active','paused') AND s.state='pending' AND s.scheduledAt<=? ORDER BY s.scheduledAt,s.rowid LIMIT 1`;
export const nextDue=db=>db.prepare(dueQuery).get(now());
function complete(db) {
    db.exec(`UPDATE daily_strategies SET state='completed',reason=NULL WHERE state IN ('active','paused')
        AND NOT EXISTS(SELECT 1 FROM daily_slots WHERE strategy=daily_strategies.id AND state='pending')`);
}
function recover(db) {
    // A process can die between journaling an order and finalizing its slot. The journal wins
    // even after the grace window, a pause or a grant change. Never transmit it a second time.
    db.exec(`UPDATE daily_slots SET state='submitted',reason=NULL WHERE state='pending'
        AND EXISTS(SELECT 1 FROM signed_orders o WHERE o.id=daily_slots.requestId)`);
    complete(db);
}
export function changeBinding(db,version,save) {
    transaction(db,()=>{
        recover(db);
        save();
        db.prepare("UPDATE daily_strategies SET state='stopped',reason='Grant version changed.' WHERE version<>? AND state IN ('active','paused')").run(version);
    });
}
export function isStrategyOrder(db,id) {
    return !!db.prepare('SELECT 1 FROM daily_slots WHERE requestId=?').get(id);
}
function present(row) {
    return {...row,startAt:String(row.startAt),days:String(row.days),nextAt:row.nextAt==null?null:String(row.nextAt)};
}
export function listStrategies(db,browserRow) {
    recover(db);
    const list=db.prepare(`SELECT d.*,(SELECT MIN(scheduledAt) FROM daily_slots WHERE strategy=d.id AND state='pending' AND d.state='active') AS nextAt
        FROM daily_strategies d ORDER BY d.rowid DESC`).all();
    const slots=db.prepare(`SELECT slot,scheduledAt,requestId,state,reason FROM daily_slots
        WHERE strategy=? AND state<>'pending' ORDER BY slot`);
    const journal=db.prepare('SELECT * FROM signed_orders WHERE id=?');
    return {strategies:list.map(row=>({...present(row),runs:slots.all(row.id).map(s=>{
        const order=s.state==='submitted'?journal.get(s.requestId):null;
        return {...s,scheduledAt:String(s.scheduledAt),...(order?{order:browserRow(order)}:{})};
    })}))};
}
export async function modifyStrategy(db,command,args,binding,validateGrant) {
    const {id,version}=args;
    requireStrategy(typeof id==='string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id),'Expected a lowercase UUID v4 strategy ID.');
    const existing=db.prepare('SELECT * FROM daily_strategies WHERE id=?').get(id);
    if(command==='strategy-start') {
        const {side,lots,limitPriceMicros,startAt,days}=args;
        if(existing) {
            requireStrategy(existing.version===version && existing.side===side && existing.lots===lots &&
                existing.limitPriceMicros===limitPriceMicros && String(existing.startAt)===startAt && String(existing.days)===days,
                'Strategy ID belongs to a different instruction.');
            return {id};
        }
        requireStrategy(binding.version===version,'Selected grant version changed.');
        requireStrategy(['buy','sell'].includes(side),'Select buy or sell.');
        for(const [k,v] of Object.entries({lots,limitPriceMicros,startAt,days})) {
            try {uint64(v,k);} catch(e) {throw Object.assign(e,{code:'INVALID_STRATEGY'});}
        }
        requireStrategy(Number(days)<=365,'Choose 1 to 365 daily orders.');
        requireStrategy(Number(startAt)>=now()-30 && Number(startAt)<=253370764799,'Choose a first execution now or in the future.');
        await validateGrant({side,lots,limitPriceMicros,startAt,days});
        transaction(db,()=>{
            db.prepare("INSERT INTO daily_strategies(id,version,side,lots,limitPriceMicros,startAt,days,state) VALUES(?,?,?,?,?,?,?,'active')")
                .run(id,version,side,lots,limitPriceMicros,Number(startAt),Number(days));
            const insert=db.prepare('INSERT INTO daily_slots(strategy,slot,scheduledAt,requestId) VALUES(?,?,?,?)');
            const collision=db.prepare('SELECT 1 FROM signed_orders WHERE id=?');
            for(let slot=1;slot<=Number(days);slot++) {
                const requestId='folio-daily-'+id+'-'+slot;
                requireStrategy(!collision.get(requestId),'Strategy order ID already exists.');
                insert.run(id,slot,Number(startAt)+(slot-1)*day,requestId);
            }
        });
        return {id};
    }
    requireStrategy(existing?.version===version,'Unknown strategy or version.');
    recover(db);
    const state=db.prepare('SELECT state FROM daily_strategies WHERE id=?').get(id).state;
    if(command==='strategy-pause') {
        db.prepare("UPDATE daily_strategies SET state='paused' WHERE id=? AND state='active'").run(id);
        return {id};
    }
    requireStrategy(binding.version===version && ['active','paused'].includes(state),'Strategy already ended or grant version changed.');
    if(state==='active') return {id};
    try {await validateGrant(existing);}
    catch(error) {
        if(error.code==='INACTIVE_GRANT') db.prepare("UPDATE daily_strategies SET state='stopped',reason=? WHERE id=?").run(error.message,id);
        throw error;
    }
    transaction(db,()=>{
        db.prepare(`UPDATE daily_slots SET state='skipped',reason='Paused at scheduled time.' WHERE strategy=? AND ${pending} AND scheduledAt<=?`).run(id,now());
        complete(db);
        db.prepare("UPDATE daily_strategies SET state='active' WHERE id=? AND state='paused'").run(id);
    });
    return {id};
}
export async function tickStrategy(db,binding,submit) {
    recover(db);
    const run=nextDue(db);
    if(!run) return false;
    const finish=db.prepare('UPDATE daily_slots SET state=?,reason=? WHERE requestId=?');
    const {id,requestId,scheduledAt}=run;
    if(binding.version!==run.version) {
        db.prepare("UPDATE daily_strategies SET state='stopped',reason='Grant version changed.' WHERE id=?").run(id);
    } else if(run.state==='paused' || now()-scheduledAt>grace) {
        const paused=run.state==='paused';
        db.prepare(`UPDATE daily_slots SET state='skipped',reason=? WHERE strategy=? AND ${pending} AND scheduledAt<=?`)
            .run(paused?'Paused at scheduled time.':'Missed the five-minute execution window.',id,paused?now():now()-grace-1);
    } else {
        try {
            await submit(run,()=>{
                if(now()<scheduledAt || now()-scheduledAt>grace) throw Object.assign(new Error('Outside the five-minute execution window.'),{code:'OUTSIDE_WINDOW'});
            });
            finish.run('submitted',null,requestId);
        } catch(error) {
            const journaled=!!db.prepare('SELECT 1 FROM signed_orders WHERE id=?').get(requestId);
            const reason=String(error.message).slice(0,500);
            transaction(db,()=>{
                finish.run(journaled?'submitted':error.code==='OUTSIDE_WINDOW'?'skipped':'failed',reason,requestId);
                if(error.code==='INACTIVE_GRANT') db.prepare("UPDATE daily_strategies SET state='stopped',reason=? WHERE id=?").run(reason,id);
            });
        }
    }
    complete(db);
    return true;
}
