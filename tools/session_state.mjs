import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {setTimeout as delay} from 'node:timers/promises';
import {Wallet} from '../app/vendor/ethers-6.17.0.js';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const check = (ok,message) => { if (!ok) throw Error(message); };
export function uint64(value,label) {
    check(typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value) && BigInt(value) < 1n << 64n,
        'Expected a positive uint64 for ' + label + '.');
    return value;
}
export function requestId(args) {
    const id = args['request-id'];
    check(typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id),'Provide a stable --request-id (1–128 letters, digits, dots, dashes or underscores).');
    return id;
}
function destination(file) {
    if (fs.existsSync(file)) return fs.realpathSync(file);
    return path.join(destination(path.dirname(file)),path.basename(file));
}
// Discovery must never initialize a signer or retrieve its secret key.
export function readSessionBinding(dir,filename) {
    const file=path.join(dir,filename);
    if(!fs.existsSync(file)) return null;
    const resolved=fs.realpathSync(file);
    check(!resolved.startsWith(root+path.sep),'Session state cannot live inside the website.');
    const folder=fs.lstatSync(dir),state=fs.lstatSync(file);
    check(folder.isDirectory() && state.isFile() && [folder,state].every(s=>s.uid===process.getuid() && !(s.mode&0o077)),
        'Session state requires owner-only access.');
    const db=new DatabaseSync(file,{readOnly:true});
    try {
        const row=db.prepare('SELECT binding FROM session WHERE id=1').get();
        return row?.binding ? JSON.parse(row.binding) : null;
    } finally { db.close(); }
}
export async function withSessionState(dir,filename,schema,callback) {
    const resolved = destination(dir);
    check(resolved !== root && !resolved.startsWith(root + path.sep),'Keep session state outside the website or agent kit.');
    fs.mkdirSync(dir,{recursive:true,mode:0o700});
    const info = fs.lstatSync(dir);
    check(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077),'State directory must belong to you and have mode 0700.');
    function database(name) {
        const file = path.join(dir,name);
        const fd = fs.openSync(file,fs.constants.O_CREAT|fs.constants.O_RDWR|fs.constants.O_NOFOLLOW,0o600);
        try {
            const s = fs.fstatSync(fd);
            check(s.isFile() && s.uid === process.getuid() && !(s.mode & 0o077),'Session database requires owner-only access.');
        } finally { fs.closeSync(fd); }
        return new DatabaseSync(file);
    }
    // One signer per directory. SQLite releases the separate OS lock even on SIGKILL.
    const lock = database('lock.sqlite');
    try {
        const deadline = Date.now()+15000;
        for (;;) {
            try { lock.exec('BEGIN EXCLUSIVE'); break; }
            catch (e) {
                if (e.errcode !== 5 || Date.now() >= deadline) throw e;
                await delay(75);
            }
        }
        const db = database(filename);
        try {
            db.exec(`PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;
                CREATE TABLE IF NOT EXISTS session (id INTEGER PRIMARY KEY CHECK(id=1), secret TEXT NOT NULL, binding TEXT);
                ${schema}`);
            return await callback(db);
        } finally { db.close(); }
    } finally { lock.close(); }
}

export function sessionSigner(db,command) {
    let state = db.prepare('SELECT * FROM session WHERE id=1').get();
    if (!state && command === 'init') {
        db.prepare('INSERT INTO session(id,secret) VALUES(1,?)').run(Wallet.createRandom().privateKey);
        state = db.prepare('SELECT * FROM session WHERE id=1').get();
    }
    check(state,'Initialize a session with init.');
    return {wallet:new Wallet(state.secret),binding:state.binding && JSON.parse(state.binding)};
}
