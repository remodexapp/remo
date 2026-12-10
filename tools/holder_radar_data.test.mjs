import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

test('the production Radar initializes the configured Elysium catalog without network calls', async()=>{
 const root=new URL('../',import.meta.url),temp=await fs.mkdtemp(path.join(os.tmpdir(),'remo-radar-production-'));
 try{
  await fs.cp(new URL('app/',root),path.join(temp,'app'),{recursive:true});
  await fs.mkdir(path.join(temp,'tools'));
  for(const name of ['holder_radar_data.mjs','radar_quotes.mjs'])await fs.copyFile(new URL('tools/'+name,root),path.join(temp,'tools',name));
  const cfg=JSON.parse(await fs.readFile(new URL('app/chain-config.json',root),'utf8'));cfg.status='active';cfg.deployment.ready=true;cfg.deployment.blockers=[];
  await fs.writeFile(path.join(temp,'app/chain-config.json'),JSON.stringify(cfg));
  const address=n=>'0x'+String(n).repeat(40),hash='0x'+'1'.repeat(64),base=address(6),operator=address(3),quote=address(7);
  const catalog={chainId:99901,quote,markets:{NVDA:{base,operator,decimals:18,name:'NVIDIA'}}};
  const manifest={chainId:99901,markets:{NVDA:{market:address(2),marketId:base,base,quote,operator,runtimeHash:hash,referenceType:'hypercore-spot-v1',referenceOracle:address(4),referenceRelay:address(5)}}};
  const {createRadarData}=await import(pathToFileURL(path.join(temp,'tools/holder_radar_data.mjs')));
  const provider={getBlock(){assert.fail('Initialization must not make a public RPC call');},getNetwork(){assert.fail('Initialization must not make a public RPC call');}};
  const data=await createRadarData({manifest,catalog,provider});
  assert.deepEqual(data.symbols,['NVDA']);data.close();
 }finally{await fs.rm(temp,{recursive:true,force:true});}
});
