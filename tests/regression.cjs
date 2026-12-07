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

// 语音输入覆盖回归：按时回填、超时后迟到不覆盖、录音中途编辑保护、取消/换页行为不变
{
  let vRenders = 0, timers = new Map(), nextTimerId = 1, activeRecs = [];
  let bannerRemoved = 0, micAttrs = {}, micText = '';
  const fakeBanner = { parentNode: { removeChild() { bannerRemoved++; } } };
  const fakeMicBtn = {
    setAttribute(k, v) { micAttrs[k] = v; },
    get textContent() { return micText; },
    set textContent(v) { micText = v; }
  };
  let abortSyncEvent = false;
  class FakeRecognition {
    constructor() {
      this.started = 0; this.stopped = 0; this.aborted = 0;
      activeRecs.push(this);
    }
    start() { this.started++; }
    stop() { this.stopped++; }
    abort() {
      this.aborted++;
      if (abortSyncEvent) {
        if (this.onerror) this.onerror({ error: 'aborted' });
        if (this.onend) this.onend();
      }
    }
  }
  const vState = {
    step: 'translate', trLang: 'henan', trDir: 'toMandarin', trAuto: false,
    trText: '', trTextFromVoice: false, interim: '', voiceNote: null,
    trResult: null, trLive: null, listening: false, voice: { status: 'idle', label: '' }
  };
  const vCtx = {
    state: vState,
    render() { vRenders++; },
    window: {
      SpeechRecognition: FakeRecognition,
      isSecureContext: true,
      setTimeout(cb) { const id = nextTimerId++; timers.set(id, cb); return id; },
      clearTimeout(id) { timers.delete(id); }
    },
    document: {
      createTextNode: s => s,
      getElementById(id) {
        if (id === 'tr-listening') return fakeBanner;
        if (id === 'tr-mic-btn') return fakeMicBtn;
        return null;
      }
    },
    el: (tag, props, children) => ({ tag, props, children, appendChild() {} }),
    t: s => s, stopSpeak() {}, abortLookup() {}, renderVoiceStatusOnly() {},
    langArt() { return null; }, voiceNotice() { return null; }, canSpeak() { return false; },
    TR_LABELS: { henan: '河南话', cantonese: '粵語（香港）', teochew: '潮州话' },
    TR_SAMPLES: { henan: ['样例'], cantonese: ['样例'], teochew: ['样例'] },
    trTranslate() {}, screen: null, console
  };
  vm.createContext(vCtx);
  vm.runInContext(
    section('  function go(step) {', '  /* ---------------- 词典索引') +
    section('  /* ---------------- 语音输入', '  function loginScreen() {'),
    vCtx
  );
  const getTextarea = () => vCtx.translateScreen().nodes
    .find(x => x.props?.class === 'tr-source').children
    .find(x => x.tag === 'textarea');

  // 1. 最终结果按时到达，照常回填，且后续迟到 onend/onresult 不再干扰
  vState.trText = '前缀'; vState.trTextFromVoice = false;
  vCtx.trStartListening();
  const rec1 = activeRecs.at(-1);
  vCtx.trFinishListening();
  assert.equal(timers.size, 1);
  rec1.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '夜个后晌' } }] });
  assert.equal(vState.trText, '前缀 夜个后晌');
  assert.equal(vState.trTextFromVoice, true);
  assert.equal(vState.listening, false);
  assert.equal(timers.size, 0, '按时收到最终结果后应清理超时定时器');
  const rendersAfterFinal = vRenders;
  getTextarea().props.oninput({ target: { value: '前缀 夜个后晌改好' } });
  rec1.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '重复迟到' } }] });
  rec1.onend();
  assert.equal(vState.trText, '前缀 夜个后晌改好');
  assert.equal(vRenders, rendersAfterFinal, '会话已结束，迟到 onend 不应再次重绘');

  // 2. 超时回填后用户改了字，迟到的最终结果不再覆盖（同时测 abort 同步派发事件）
  abortSyncEvent = true;
  vState.trText = ''; vState.trTextFromVoice = false;
  vCtx.trStartListening();
  const rec2 = activeRecs.at(-1);
  rec2.onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: '夜个后商' } }] });
  vCtx.trFinishListening();
  assert.equal(timers.size, 1);
  const [timeoutId, timeoutCb] = [...timers.entries()][0];
  timers.delete(timeoutId);
  timeoutCb();
  assert.equal(rec2.aborted, 1, '超时后必须 abort 旧会话');
  assert.equal(vState.trText, '夜个后商');
  assert.equal(vState.listening, false);
  getTextarea().props.oninput({ target: { value: '夜个后晌' } });
  rec2.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '迟到的错误终稿' } }] });
  rec2.onend();
  assert.equal(vState.trText, '夜个后晌', '超时后迟到的最终结果不得覆盖用户修改');
  abortSyncEvent = false;

  // 3. 录音中途（含 stop 等待期）用户动手改字，立即作废旧会话且不重绘打断焦点
  vState.trText = '旧文字'; vState.trTextFromVoice = false;
  vCtx.trStartListening();
  const rec3 = activeRecs.at(-1);
  rec3.onresult({ resultIndex: 0, results: [{ isFinal: false, 0: { transcript: '识别中' } }] });
  vCtx.trFinishListening();
  const rendersBeforeEdit = vRenders;
  bannerRemoved = 0; micAttrs = {}; micText = '';
  getTextarea().props.oninput({ target: { value: '用户中途手改' } });
  assert.equal(rec3.aborted, 1, '录音中途编辑必须取消当前识别会话');
  assert.equal(vState.listening, false);
  assert.equal(timers.size, 0, '录音中途编辑必须清除超时定时器');
  assert.equal(vRenders, rendersBeforeEdit, '录音中途编辑不得触发整屏重绘打断输入框焦点');
  assert.equal(bannerRemoved, 1, '应局部移除录音中提示条');
  assert.equal(micAttrs['data-state'], 'idle');
  assert.equal(micAttrs['aria-pressed'], 'false');
  rec3.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '迟到结果覆盖' } }] });
  rec3.onend();
  assert.equal(vState.trText, '用户中途手改', '录音中途改字后，迟到结果不得覆盖');

  // 4. 换页与切方言取消行为保持不变
  vState.trText = '保留原字'; vState.trTextFromVoice = false;
  vCtx.trStartListening();
  const rec4 = activeRecs.at(-1);
  vCtx.go('home');
  assert.equal(rec4.aborted, 1);
  assert.equal(vState.listening, false);
  rec4.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '换页后迟到' } }] });
  assert.equal(vState.trText, '保留原字');

  vCtx.trStartListening();
  const rec5 = activeRecs.at(-1);
  vCtx.setTrLang('cantonese');
  assert.equal(rec5.aborted, 1);
  assert.equal(vState.listening, false);
  rec5.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: '切方言后迟到' } }] });
  assert.equal(vState.trText, '保留原字');

  console.log('语音输入：按时回填、超时作废防覆盖、录音中途编辑保护、取消与换页均通过。');
}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
