import { copyReleaseFixture } from './release-fixture.mjs';
import {test} from 'node:test';import assert from 'node:assert/strict';import {mkdir,mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';import {resolve,join} from 'node:path';import {verify} from '../scripts/verify-install.mjs';import {AGENT_SCHEMA,TASK_SCHEMA} from '../shared/contracts.mjs';import {createBridgeServer} from '../deepseek/lib/bridge-server.mjs';import {createStore} from '../deepseek/lib/store.mjs';import {createServer} from 'node:http';
test('packaged schemas expose private capability and supported field types',()=>{assert.equal(AGENT_SCHEMA.properties.agentKey?.type,'string');assert.equal(TASK_SCHEMA.properties.agentKey?.type,'string');assert.equal('minimum' in TASK_SCHEMA.properties.expectedRevision,false);});
test('verify-install rejects stale and missing packaged runtime mirrors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'agent-bridge-verify-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await copyReleaseFixture(dir);
  await verify(dir);
  for (const [relative, mutate, message] of [
    ['.agents/plugins/marketplace.json', doc => { doc.plugins[0].source.path = './missing'; }, /local Codex route/],
    ['codex/.mcp.json', doc => { doc.mcpServers.agent_bridge.args = ['./missing.mjs']; }, /expected node/],
    ['deepseek/package.json', doc => { doc.dsh.bundle.patch = './missing.yml'; }, /Cordis patch/],
    ['antigravity/mcp_config.json', doc => { delete doc.mcpServers['agent-bridge'].env.AGENT_BRIDGE_AUTOSTART; }, /auto-start/],
  ]) {
    const manifest = join(dir, relative);
    const original = await readFile(manifest);
    const broken = JSON.parse(original);
    mutate(broken);
    await writeFile(manifest, JSON.stringify(broken));
    await assert.rejects(verify(dir), message);
    await writeFile(manifest, original);
  }
  for (const mirror of ['shared', 'deepseek/lib', 'codex/lib', 'antigravity/lib']) {
    const target = join(dir, mirror, 'contracts.mjs');
    const original = await readFile(target);
    await writeFile(target, '// stale\n');
    const mirrorPattern = mirror.replace('/', '[/\\\\]');
    await assert.rejects(verify(dir), new RegExp(`${mirrorPattern}[/\\\\]contracts\\.mjs: runtime byte mismatch`));
    await rm(target);
    await assert.rejects(verify(dir), { code: 'ENOENT', path: target });
    await writeFile(target, original);
  }
  const deepseekLifecycle = join(dir, 'deepseek/lib/lifecycle.mjs');
  await writeFile(deepseekLifecycle, '// stale\n');
  await assert.rejects(verify(dir), /deepseek[/\\]lib[/\\]lifecycle\.mjs: runtime byte mismatch/);
});
test('oversized legacy and v2 messages fail explicitly and events never auto-notify',async()=>{await mkdir(resolve('work/peripheral'),{recursive:true});const dir=await mkdtemp(resolve('work/peripheral/http-'));const store=createStore({stateDir:dir,logger:{warn(){}}});let deliveries=0;const bridge=createBridgeServer({ctx:{sessionController:{list:async()=>({items:[{sessionId:'session-test',cwd:process.cwd(),agentAvailable:true,blank:false}]}),prompt:async()=>{deliveries++;return {accepted:true}},follow:(_p,signal)=>(async function*(){yield {type:'snapshot',cursor:0};await new Promise(r=>signal.addEventListener('abort',r,{once:true}));})()}},store,config:{prefix:'/agent-bridge',stateDir:dir,autoNotify:true},codexRef:{client:null}});await bridge.init();const server=createServer(bridge.handle);await new Promise(r=>server.listen(0,'127.0.0.1',r));const call=async(route,args)=>{const response=await fetch(`http://127.0.0.1:${server.address().port}/agent-bridge${route}`,{method:'POST',headers:{authorization:'Bearer '+store.token(),'content-type':'application/json'},body:JSON.stringify(args)});return {status:response.status,...await response.json()};};try{let reply=await call('/tasks/send',{sessionId:'session-test',summary:'x'.repeat(4001)});assert.equal(reply.status,413);assert.equal(reply.error.code,'request/too-large');assert.match(reply.error.message,/4001/);assert.match(reply.error.message,/4000/);const a=(await call('/v2/agent',{action:'register',side:'codex',sessionId:'sender'})).value,b=(await call('/v2/agent',{action:'register',side:'deepseek',sessionId:'session-test'})).value;reply=await call('/v2/task',{action:'send',side:'codex',actorId:a.id,agentKey:a.agentKey,recipientId:b.id,content:'x'.repeat(4001),requestId:'long'});assert.equal(reply.status,413);assert.equal(reply.error.code,'request/too-large');assert.match(reply.error.message,/4000/);reply=await call('/events',{summary:'automatic stop event'});assert.equal(reply.value.delivered,false);assert.equal(deliveries,0);}finally{bridge.dispose();server.closeAllConnections();await new Promise(r=>server.close(r));await store.close();await rm(dir,{recursive:true,force:true});}});
import {tmpdir} from 'node:os';
