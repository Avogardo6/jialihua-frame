'use strict';
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
function section(from, to) {
  const a = html.indexOf(from), b = html.indexOf(to, a + from.length);
  assert(a >= 0 && b > a, from);
  return html.slice(a,b);
}
const dict = JSON.parse(html.match(/<script id="dialect-dict" type="application\/json">([^\n]+)<\/script>/)[1]);
let replaced = 0, renders = 0, requests = [], stored = new Map();
const resultNode = { replaceChildren() { replaced++; } };
const state = { contrib:[], feedbackList:[], trText:'排场', trLang:'henan', trAuto:false, trDir:'toMandarin' };
const context = {
  BASE_DICT:dict, state, render(){renders++;}, IS_DEMO:true, AbortController, console,
  fetch(url, opts) { requests.push({url,opts}); return new Promise(()=>{}); },
  window:{setTimeout:()=>1,clearTimeout:()=>{}},
  localStorage:{setItem(key,value){stored.set(key,value);}},
  document:{createTextNode:s=>s,getElementById:id=>id==='tr-output'?resultNode:null},
  el:(tag,props,children)=>({tag,props,children,appendChild(){}}),
  t:s=>s, stopSpeak(){}, renderVoiceStatusOnly(){}, go(){}, canSpeak(){return false;},
  trSpeechSupported(){return false;}, trVoiceNotice(){return null;}, voiceNotice(){return null;}, langArt(){return null;},
  TR_LABELS:{}, TR_SAMPLES:{henan:['样例']}, screen:null, trCancelListening(){},
};
vm.createContext(context);
vm.runInContext(section('  function go(step) {','  /* ---------------- 词典索引')+section('  var VARIANT_MAP = {','  /* ---------------- 语音输入')+
   section('  function translateScreen() {','  function loginScreen() {')+
   section('  var CONTRIB_LOCAL_KEY =','  function exportCommunityJson()')+'\nrebuildIndexes()', context);
async function run() {
const checks = [
['henan','夜个后晌俺去街上了','「昨天」「下午」「我」去街上了'],
['henan','俺这两天不得劲','「我」这两天「不舒服」'],
['cantonese','佢哋听日过嚟食饭','「他们」「明天」「过来」「吃」饭'],
['cantonese','我琴日唔舒服，要去睇医生','我「昨天」「不舒服」，要去「看病」'],
['teochew','伊昨日转厝了','「他」昨日「回家」了'],
['teochew','汝底时来只块','「你」「什么时候」来「这里」'],
['henan','俺在高中上学，后来上中专','「我」在高中上学，后来上中专'],
['henan','俺看见布偶猫了','「我」看见布偶猫了'],
['henan','高中，中！','高中，「行、可以、好」！'],
];
for (const [lang,input,expected] of checks) assert.equal(context.trScan(lang,input).assembled, expected, input);
assert.equal(context.trExact('henan','中').m,'行、可以、好');
assert.equal(context.trScanBack('cantonese','他昨天不舒服，没有去上班').assembled,'「佢」「琴日」「唔舒服」，「冇」去上班');
assert.equal(context.trScanBack('cantonese','我会查看资料，看书').assembled,'我会查看资料，「睇」书');
assert.equal(context.trScanBack('cantonese','这个办法很可靠，我没说不可以').assembled,'这个办法很可靠，我没说不可以');
console.log('翻译：13 条通过');
context.IS_DEMO=false;
let completeOld;
context.fetch = (url,opts) => {
  requests.push({url,opts}); return new Promise(resolve=>{completeOld=resolve;});
};
context.trTranslate();
assert.equal(state.trLive.status,'loading'); assert.equal(requests.length,1);
const ta = context.translateScreen().nodes.find(x=>x.props?.class==='tr-source').children.find(x=>x.tag==='textarea');
const before = renders;
ta.props.oninput({target:{value:'俺这两天不得劲'}});
assert.equal(state.trLive,null); assert.equal(state.trResult,null);
assert(requests[0].opts.signal.aborted); assert.equal(replaced,1); assert.equal(renders,before,'do not replace focused textarea');
completeOld({ok:true,json:async()=>({senses:[{meaning:'旧结果'}]})});
await new Promise(setImmediate); assert.equal(state.trLive,null);
context.trTranslate(); assert.equal(state.trResult.assembled,'「我」这两天「不舒服」');
console.log('查词：取消旧请求、丢弃晚到响应、保留输入框、新输入正常翻译');
// 离开查询页后再回来，不能恢复一个永远不会完成的转圈状态。
state.step='translate'; state.trText='排场';
context.trTranslate(); const navRequest=requests.at(-1); assert.equal(state.trLive.status,'loading');
context.go('home'); context.go('translate');
assert(navRequest.opts.signal.aborted); assert.equal(state.trLive,null); assert.equal(state.trResult,null);
// 响应头先到，响应正文慢到时，超时仍须生效。
let clearCount=0, timeoutCallback;
context.window.setTimeout=cb=>{timeoutCallback=cb;return 9;};
context.window.clearTimeout=()=>{clearCount++;};
context.fetch=async(url,opts)=>({ok:true,json:()=>new Promise((resolve,reject)=>{
  opts.signal.addEventListener('abort',()=>reject(new DOMException('Aborted','AbortError')));
})});
context.trTranslate(); await new Promise(setImmediate);
assert.equal(clearCount,0,'收到响应头不应取消正文的超时');
timeoutCallback(); await new Promise(setImmediate);
assert.equal(state.trLive.code,'TIMEOUT'); assert.equal(context.lookupController,null); assert.equal(clearCount,1);

context.IS_DEMO=true;
Object.assign(state,{fbLang:'henan',fbTerm:'！！',fbMeaning:'测试词义',fbNote:''});
context.submitAddWord();
assert.equal(state.fbMsg.kind,'bad');assert.equal(state.contrib.length,0);assert.equal(stored.size,0);
Object.assign(state,{fbTerm:'家试词儿',fbMeaning:'测试词义',fbDesc:'测试反馈'});
context.localStorage.setItem=()=>{throw Error('storage denied');};
context.submitAddWord(); assert.equal(state.fbMsg.kind,'bad'); assert.equal(state.fbTerm,'家试词儿'); assert.equal(state.contrib.length,0);
context.submitBugReport(); assert.equal(state.fbMsg.kind,'bad'); assert.equal(state.fbDesc,'测试反馈'); assert.equal(state.feedbackList.length,0);
context.localStorage.setItem=(key,value)=>stored.set(key,value);
context.submitAddWord();assert.equal(state.fbMsg.text,'addWordOkLocal');assert.equal(context.trExact('henan','家试词儿').m,'测试词义');assert.equal(state.fbTerm,'');
context.submitBugReport();assert.equal(state.fbMsg.text,'bugOkLocal');assert.equal(state.fbDesc,'');assert.equal(stored.size,2);
// 服务端明确落盘时，本地存储不可用也不应误报失败。
context.IS_DEMO=false;context.localStorage.setItem=()=>{throw Error('storage denied');};
state.fbDesc='已在后端保存';
context.fetch=async()=>({status:201,json:async()=>({saved:true,item:{id:'server-example',message:'已在后端保存'}})});
context.submitBugReport();await new Promise(setImmediate);assert.equal(state.fbMsg.text,'bugOk');assert.equal(state.fbDesc,'');
// 服务端也落盘失败时，必须保留表单。
state.fbDesc='后端没能保存';
context.fetch=async()=>({status:201,json:async()=>({saved:false,item:{id:'server-fail',message:'后端没能保存'}})});
context.submitBugReport();await new Promise(setImmediate);assert.equal(state.fbMsg.kind,'bad');assert.equal(state.fbDesc,'后端没能保存');

let sends=0, resolveSubmit;
context.fetch=(url, opts)=>{sends++;return new Promise(resolve=>{resolveSubmit=resolve;});};
state.fbDesc='第一次反馈说明';context.submitBugReport();context.submitBugReport();assert.equal(sends,1);
state.fbDesc='接着编辑的新草稿';
resolveSubmit({status:201,json:async()=>({saved:true,item:{id:'click-test',message:'第一次反馈说明'}})});
await new Promise(setImmediate);assert.equal(state.fbDesc,'接着编辑的新草稿');
state.fbTerm='第一次添词';state.fbMeaning='第一种解释';state.fbNote='';
context.submitAddWord(); context.submitAddWord(); assert.equal(sends,2);
state.fbTerm='正在填的下一个词';
resolveSubmit({status:201,json:async()=>({saved:true,entry:{lang:'henan',d:'第一次添词',m:'第一种解释'}})});
await new Promise(setImmediate);assert.equal(state.fbTerm,'正在填的下一个词');
console.log('新增前端回归：切页取消后不再卡住，正文迟到可超时，重复点击不重复提交，旧响应不清空新草稿。');
console.log('添词与反馈：无效词被拒绝、本地写失败保留表单，成功落盘正常清空。');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
