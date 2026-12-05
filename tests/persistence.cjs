'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const readline = require('node:readline');
const root = path.resolve(__dirname,'..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'jiaxianghua-persist-'));
const src = path.join(dir,'src');
fs.mkdirSync(src);
fs.copyFileSync(path.join(root,'server.mjs'),path.join(dir,'server.mjs'));
fs.copyFileSync(path.join(root,'src/dialect-dict.json'),path.join(src,'dialect-dict.json'));
let child;
async function boot() {
  child=spawn(process.execPath,['server.mjs','--port','0'],{cwd:dir,env:{PATH:process.env.PATH,HOME:process.env.HOME},stdio:['ignore','pipe','pipe']});
  child.stderr.resume();
  return new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('启动超时')),5000);
    child.once('error',err=>{clearTimeout(timer);reject(err);});
    child.once('exit',code=>{clearTimeout(timer);reject(new Error('后端提前退出：'+code));});
    readline.createInterface({input:child.stdout}).on('line',line=>{
      const m=line.match(/http:\/\/127\.0\.0\.1:\d+/);
      if(m){clearTimeout(timer);resolve(m[0]);}
    });
  });
}
async function close() {
  if(!child||child.exitCode!==null||child.signalCode!==null)return;
  await new Promise(resolve=>{child.once('exit',resolve);child.kill();});
}
(async()=>{
  let url=await boot();
  const post=(route,body)=>fetch(url+route,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  const get=async route=>(await fetch(url+route)).json();
  const cases=[
    {route:'/api/contrib',file:'dialect-contrib.json',key:'entries',body:{lang:'henan',term:'落盘验收词',meaning:'测试词义'}},
    {route:'/api/feedback',file:'feedback-log.json',key:'items',body:{kind:'bug',message:'落盘验收反馈'}}
  ];
  for(const {route,file,key,body} of cases){
    const output=path.join(src,file);
    // 启动完成后，用同名目录模拟原子替换失败；移走后同一请求应能成功重试。
    fs.mkdirSync(output);
    assert.equal((await (await post(route,body)).json()).saved,false,route);
    assert.equal((await get(route))[key].length,0,route+'：未落盘的数据不应可见');
    fs.rmdirSync(output);
    const res=await post(route,body);
    assert.equal(res.status,201,route+'：恢复后应可原样重试');
    assert.equal((await res.json()).saved,true,route);
    assert.equal(JSON.parse(fs.readFileSync(output))[key].length,1,route);
  }
  const twin=await Promise.all([1,2].map(()=>post('/api/contrib',{lang:'henan',term:'并发验收词',meaning:'测试词义'})));
  assert.deepEqual(twin.map(r=>r.status).sort(),[201,409]);
  const parallel=await Promise.all([1,2].map(i=>post('/api/feedback',{kind:'bug',message:'并发合法反馈 '+i})));
  assert(parallel.every(r=>r.status===201));
  await close();
  url=await boot();
  assert.equal((await get('/api/contrib')).entries.length,2);
  assert.equal((await get('/api/feedback')).items.length,3);
  console.log('后端：落盘失败不可见，恢复后可重试，并发提交与重启核对均通过。');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(async()=>{await close();fs.rmSync(dir,{recursive:true,force:true});});
