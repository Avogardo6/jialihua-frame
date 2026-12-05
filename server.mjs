// 家乡话 · 词典与语音后端
// 职责：
//   1. 持有知乎 CLI 与千问 TTS（DashScope）凭据，前端永远拿不到 API Key / Secret
//   2. 本地词库优先（基础词库 + 用户共创词库 + 已学词库）；查不到才联网搜
//   3. 语音合成四级链路：千问语音生成模型（qwen3-tts-flash）→ 预生成/edge-tts 神经嗓音 → 浏览器兜底
//   4. 用户添词与 Bug 反馈原子落盘，并发安全
//
// 用法：
//   node server.mjs --port 8794
//   DASHSCOPE_API_KEY=sk-xxx node server.mjs --port 8794
//   ZHIHU_CLI=/path/to/run.sh DASHSCOPE_API_KEY=sk-xxx node server.mjs --port 8794
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import { execFile } from 'child_process';
import crypto from 'crypto';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_ROOT = fs.realpathSync(__dirname);

// 自动加载项目根目录下的 .env（零依赖；进程已有同名环境变量时以进程环境变量优先）
(function loadDotEnv() {
  const envFile = path.join(__dirname, '.env');
  if (!fs.existsSync(envFile)) return;
  try {
    const lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (!process.env[key] && val) process.env[key] = val;
    }
  } catch (e) {
    console.warn('读取 .env 失败:', e.message);
  }
})();
const SRC = path.join(__dirname, 'src');
const LEARNED_FILE = path.join(SRC, 'dialect-learned.json');      // 联网学到的词，落盘在这里
const CONTRIB_FILE = path.join(SRC, 'dialect-contrib.json');      // 用户共创添加的词条
const FEEDBACK_FILE = path.join(SRC, 'feedback-log.json');        // 用户提交的 Bug 与建议反馈
const BASE_DICT_FILE = path.join(SRC, 'dialect-dict.json');       // 人工校对过的基础词库
const TTS_CACHE = path.join(__dirname, 'assets', 'audio', 'tts'); // 合成音频缓存（不直接静态暴露）
const PUBLIC_LEX_DIR = path.join(__dirname, 'assets', 'audio', 'lex');
const PUBLIC_IMG_DIR = path.join(__dirname, 'assets', 'img');
const PUBLIC_AUDIO_INDEX = path.join(__dirname, 'assets', 'audio', 'index.json');
const PUBLIC_INDEX_HTML = path.join(__dirname, 'index.html');

// ——— 凭据只存在于后端进程，不下发到页面 ———
const CLI = process.env.ZHIHU_CLI || '';
const HAS_CLI = !!CLI && fs.existsSync(CLI);

// 千问 TTS（阿里云百炼 DashScope）配置
const DASHSCOPE_API_KEY = (process.env.DASHSCOPE_API_KEY || process.env.QWEN_API_KEY || '').trim();
const DASHSCOPE_BASE_URL = (process.env.DASHSCOPE_BASE_URL || 'https://dashscope.aliyuncs.com').replace(/\/+$/, '');
const QWEN_TTS_MODEL = (process.env.QWEN_TTS_MODEL || 'qwen3-tts-flash').trim();
const HAS_QWEN_TTS = !!DASHSCOPE_API_KEY;

// 按语种匹配千问自然音色（支持环境变量覆盖）
// - mandarin: Serena（苏瑶，温柔自然普通话）
// - henan: Ethan（晨煦，温暖北方口音；配 qwen3-tts-instruct-flash 时自动附加河南方言指令）
// - cantonese: Kiki（阿清，粤语原生音色）
// - teochew: Roy（阿杰，闽南语近亲方言音色）
const QWEN_VOICES = {
  mandarin: (process.env.QWEN_VOICE_MANDARIN || 'Serena').trim(),
  henan: (process.env.QWEN_VOICE_HENAN || 'Ethan').trim(),
  cantonese: (process.env.QWEN_VOICE_CANTONESE || 'Kiki').trim(),
  teochew: (process.env.QWEN_VOICE_TEOCHEW || 'Roy').trim()
};
const QWEN_DIALECT_INSTRUCTIONS = {
  henan: '请用亲切自然的河南方言口音朗读，语速平稳温和，适合长辈收听。',
  cantonese: '请用自然地道的香港粤语口音朗读，语气温和清晰。',
  teochew: '请用温和自然的闽南潮汕腔调朗读，吐字清晰平稳。',
  mandarin: '请用温暖亲切、自然柔和的普通话朗读，语速适中。'
};

// 解析本机 uvx / edge-tts 路径（兼容非交互 shell 缺少 ~/.local/bin 的情况）
function resolveEdgeTtsCmd() {
  const home = os.homedir();
  const edgeCandidates = [
    path.join(home, '.local', 'bin', 'edge-tts'),
    '/opt/homebrew/bin/edge-tts',
    '/usr/local/bin/edge-tts'
  ];
  for (const p of edgeCandidates) {
    if (fs.existsSync(p)) return { bin: p, prefix: [] };
  }
  const uvxCandidates = [
    path.join(home, '.local', 'bin', 'uvx'),
    '/opt/homebrew/bin/uvx',
    '/usr/local/bin/uvx'
  ];
  for (const p of uvxCandidates) {
    if (fs.existsSync(p)) return { bin: p, prefix: ['edge-tts'] };
  }
  return { bin: 'uvx', prefix: ['edge-tts'] };
}
const EDGE_TTS_CMD = resolveEdgeTtsCmd();

const ALLOWED_LANGS = new Set(['henan', 'cantonese', 'teochew']);
const ALLOWED_TTS_LANGS = new Set(['mandarin', 'henan', 'cantonese', 'teochew']);
const ALLOWED_FEEDBACK_KINDS = new Set(['bug', 'word', 'voice', 'other']);
const LANG_HINT = {
  henan: '河南话 河南方言',
  cantonese: '粤语 广东话',
  teochew: '潮州话 潮汕话'
};

/* ---------------- 词库与反馈读写（原子写 + 串行链） ---------------- */

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return (parsed && typeof parsed === 'object') ? parsed : fallback;
  } catch (e) {
    console.warn('读取 JSON 失败 (' + path.basename(file) + '):', e.message);
    return fallback;
  }
}

const baseDict = readJson(BASE_DICT_FILE, { dict: {}, labels: {} });
// 粤语字音：rime 词表 + 中大审音配词字库校正，CC-BY-4.0
const JYUTPING = (() => {
  const list = readJson(path.join(SRC, 'cantonese-jyutping.json'), []);
  const m = Object.create(null);
  if (Array.isArray(list)) {
    for (const e of list) {
      if (e && e.d) m[e.d] = { jyutping: e.jyutping || '', src: e.jpSrc || '' };
    }
  }
  return m;
})();

function createSafeStore(file, defaultObj, validateFn) {
  let writable = true;
  let data = defaultObj();
  if (fs.existsSync(file)) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (validateFn(raw)) {
        data = raw;
      } else {
        writable = false;
        console.error(`警告：${path.basename(file)} 结构异常，本次运行禁止覆盖原文件`);
      }
    } catch (e) {
      writable = false;
      console.error(`警告：${path.basename(file)} 解析失败，本次运行禁止覆盖原文件:`, e.message);
    }
  }
  // 同一 Node 进程内，原子替换与发布内存状态不跨 await。
  // 写失败时保留上一个已落盘的状态，后续请求可以安全重试。
  function commit(next) {
    if (!writable) return false;
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 1) + '\n');
      fs.renameSync(tmp, file);
      data = next;
      return true;
    } catch (e) {
      console.error(`写入 ${path.basename(file)} 失败:`, e.message);
      try { fs.unlinkSync(tmp); } catch (_) {}
      return false;
    }
  }
  return { get data() { return data; }, commit };
}

const learnedStore = createSafeStore(
  LEARNED_FILE,
  () => ({ note: '联网学到并落盘的词条，供下次直接命中', entries: Object.create(null) }),
  (raw) => raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' && !Array.isArray(raw.entries)
);
// 转为无原型对象防原型污染
{
  const safeEntries = Object.create(null);
  for (const [k, v] of Object.entries(learnedStore.data.entries || {})) safeEntries[k] = v;
  learnedStore.data.entries = safeEntries;
}

const contribStore = createSafeStore(
  CONTRIB_FILE,
  () => ({ note: '用户共创提交的方言词条（默认标为待核实，便于持续校对）', entries: [] }),
  (raw) => raw && typeof raw === 'object' && Array.isArray(raw.entries)
);

const feedbackStore = createSafeStore(
  FEEDBACK_FILE,
  () => ({ note: '用户提交的问题反馈与改进建议', items: [] }),
  (raw) => raw && typeof raw === 'object' && Array.isArray(raw.items)
);

// 输入归一化：用户说话、粘贴常带标点和空格，去掉再查
function normalizeTerm(raw) {
  let t = String(raw || '');
  t = t.replace(/[\s\u3000]+/g, '');
  t = t.replace(/[，。！？、；：""''“”‘’（）《》【】「」『』…—～·,.!?;:"'()<>\[\]\-]/g, '');
  return t;
}

// 繁简折叠：单字等长映射
const VARIANT_MAP = {
  '個':'个','們':'们','這':'这','那':'那','說':'说','話':'话','麼':'么','嗎':'吗',
  '來':'来','時':'时','會':'会','對':'对','開':'开','關':'关','過':'过','還':'还',
  '裡':'里','著':'着','兒':'儿','點':'点','樣':'样','誰':'谁','買':'买','賣':'卖',
  '錢':'钱','車':'车','東':'东','聽':'听','見':'见','頭':'头','體':'体','歲':'岁',
  '醫':'医','藥':'药','飯':'饭','麵':'面','雞':'鸡','魚':'鱼','豬':'猪','靚':'靓',
  '細':'细','幾':'几','尋':'寻','轉':'转','塊':'块','攏':'拢','無':'无','飲':'饮',
  '凍':'冻','謝':'谢','邊':'边','間':'间','長':'长','輩':'辈','親':'亲','愛':'爱'
};
function foldVariants(t) {
  let out = '';
  for (const ch of t) out += (VARIANT_MAP[ch] || ch);
  return out;
}

function lookupLocal(term, lang) {
  if (!ALLOWED_LANGS.has(lang)) return null;
  const cands = [];
  const push = (v) => { if (v && cands.indexOf(v) < 0) cands.push(v); };
  push(term);
  push(normalizeTerm(term));
  push(foldVariants(normalizeTerm(term)));
  for (const cand of cands) {
    const hit = lookupLocalExact(cand, lang);
    if (hit) { hit.matchedAs = cand === term ? null : cand; return hit; }
  }
  return null;
}

function computeAdvice(senses) {
  if (!Array.isArray(senses) || !senses.length) return { adviceCode: '', advice: '' };
  if (senses.length > 1) {
    return {
      adviceCode: 'multi',
      advice: '这个词有好几种说法，具体是哪个意思，得看说话时的前后文。'
    };
  }
  if (!senses[0].confirmed) {
    return {
      adviceCode: 'unverified',
      advice: '只有一篇资料提到这个说法，还不能确定，最好再问问说话的人。'
    };
  }
  return { adviceCode: '', advice: '' };
}

function lookupLocalExact(term, lang) {
  if (!ALLOWED_LANGS.has(lang)) return null;
  const list = (baseDict.dict && Array.isArray(baseDict.dict[lang])) ? baseDict.dict[lang] : [];
  const exact = list.find((e) => e.d === term);
  if (exact) {
    // 只有粤语词条才挂粤拼，避免潮州话同形字（食、睇、阿公）误标粤音
    const jp = lang === 'cantonese' ? (JYUTPING[exact.d] || {}) : {};
    return {
      source: 'base',
      senses: [{
        meaning: exact.m,
        note: exact.note || '',
        evidence: exact.src || '基础词库',
        confirmed: true,
        jyutping: jp.jyutping || '',
        jyutpingSrc: jp.src || ''
      }],
      refs: [],
      adviceCode: '',
      advice: ''
    };
  }
  // 用户共创词条（优先于联网检索，诚实标注待核实）
  const userHit = contribStore.data.entries.find((e) => e.lang === lang && (e.d === term || foldVariants(normalizeTerm(e.d)) === term));
  if (userHit) {
    return {
      source: 'contrib',
      senses: [{
        meaning: userHit.m,
        note: userHit.note || '',
        evidence: '乡音共创 · 用户补充（待核实）',
        confirmed: false
      }],
      refs: [],
      learnedAt: userHit.createdAt || null,
      adviceCode: 'unverified',
      advice: '这是用户补充的新词，尚未经多人核实，拿不准时请以说话人本意为准。'
    };
  }
  const key = lang + '|' + term;
  const entry = Object.prototype.hasOwnProperty.call(learnedStore.data.entries, key) ? learnedStore.data.entries[key] : null;
  if (entry && Array.isArray(entry.senses) && entry.senses.length) {
    const adv = computeAdvice(entry.senses);
    return {
      source: 'learned',
      senses: entry.senses,
      refs: Array.isArray(entry.refs) ? entry.refs : [],
      learnedAt: entry.at || null,
      adviceCode: adv.adviceCode,
      advice: adv.advice
    };
  }
  return null;
}

/* ---------------- 联网检索 ---------------- */

function runCli(args, timeoutMs) {
  return new Promise((resolve) => {
    if (!HAS_CLI) {
      return resolve({ ok: false, code: 'CLI_NOT_CONFIGURED',
        message: '没有配置联网检索工具，只能用本地词库。' });
    }
    execFile('bash', [CLI, ...args], { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err && !stdout) {
        console.warn('CLI 调用失败:', err.message || err);
        return resolve({ ok: false, code: 'SPAWN_FAILED', message: '检索工具调用失败' });
      }
      let j;
      try { j = JSON.parse(stdout); } catch (e) {
        return resolve({ ok: false, code: 'BAD_JSON', message: '返回内容不是有效 JSON' });
      }
      if (!j || typeof j !== 'object') {
        return resolve({ ok: false, code: 'BAD_JSON', message: '返回结构异常' });
      }
      if (j.ok === false && j.error) {
        return resolve({ ok: false, code: j.error.code || 'CLI_ERROR', message: j.error.message || '检索工具不可用' });
      }
      if (j.Code !== 0) {
        const known = { 30001: 'RATE_LIMITED', 30002: 'QUOTA_EXCEEDED' };
        return resolve({ ok: false, code: known[j.Code] || ('CODE_' + j.Code), message: j.Message || '检索失败' });
      }
      const items = (j.Data && Array.isArray(j.Data.Items)) ? j.Data.Items : [];
      resolve({ ok: true, items });
    });
  });
}

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const escapeRe = (s) => String(s || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function cleanExtractedMeaning(raw) {
  let s = clean(raw);
  s = s.replace(/[，,、\s]+[a-zA-Z\u4e00-\u9fa5]{1,6}\s*[-—–:：→>]{1,2}.*$/, '');
  s = s.replace(/[-—–~～]+$/, '');
  s = s.replace(/^[的、，,。:：\-—～~\s]+/, '');
  s = s.replace(/(的意思|的说法|之意)$/, '').trim();
  if ((s.match(/\(/g) || []).length !== (s.match(/\)/g) || []).length) {
    s = s.replace(/^[()]+|[()]+$/g, '').trim();
  }
  if ((s.match(/（/g) || []).length !== (s.match(/）/g) || []).length) {
    s = s.replace(/^[（）]+|[（）]+$/g, '').trim();
  }
  return s;
}

function harvestSenses(term, docs) {
  const bucket = new Map();
  const norm = (s) => s.replace(/[，,、。；;：:\s()（）]/g, '').replace(/(的意思|的说法|之意)$/, '');
  const T = escapeRe(term);
  const patterns = [
    new RegExp('[「“"\'‘]?' + T + '[」”"\'’]?\\s*[-—–:：]{1,2}\\s*([^\\n。；;～~—]{2,26})', 'g'),
    new RegExp(T + '\\s*[，,]?\\s*(?:就是|即是|即係|意思是|指的是|意为|解释为|表示)\\s*([^\\n。；;，—]{2,26})', 'g'),
    new RegExp('([^\\n。；;，—]{2,18})\\s*(?:->|→|＞|=>)\\s*' + T + '(?![\\u4e00-\\u9fa5])', 'g')
  ];

  const BAD = /(粤语|潮汕话|潮州话|河南话|普通话|方言|知乎|答主|下载|版本|大小|更新|权限|隐私|备案|开发者|MB|http|www|APP|应用)/i;
  const NOT_A_DEFINITION = /[！!？?…]|^[、，,。:：]/;

  for (const d of docs) {
    if (!d || !d.text) continue;
    const srcKey = d.url || d.title || '';
    if (!srcKey) continue;
    for (const re of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(d.text)) !== null) {
        const mean = cleanExtractedMeaning(m[1]);
        if (!mean || mean.length < 2 || mean.length > 24) continue;
        if (BAD.test(mean)) continue;
        if (NOT_A_DEFINITION.test(mean)) continue;
        if (mean === term || mean.includes(term)) continue;
        if (mean.length <= 3 && [...mean].filter((ch) => term.includes(ch)).length >= mean.length - 1) continue;
        if (!/[\u4e00-\u9fa5]/.test(mean)) continue;
        const k = norm(mean);
        if (!k) continue;
        if (!bucket.has(k)) bucket.set(k, { text: mean, sources: new Map() });
        const cell = bucket.get(k);
        cell.sources.set(srcKey, { title: d.title || d.url, url: d.url || '', from: d.from || '' });
        if (mean.length < cell.text.length) cell.text = mean;
      }
    }
  }

  return Array.from(bucket.values())
    .map((c) => ({ meaning: c.text, refs: Array.from(c.sources.values()) }))
    .sort((a, b) => b.refs.length - a.refs.length);
}

const inFlightLookup = new Map();

async function lookupOnline(term, lang) {
  const inflightKey = lang + '|' + term;
  if (inFlightLookup.has(inflightKey)) return inFlightLookup.get(inflightKey);

  const task = (async () => {
    const hint = LANG_HINT[lang] || '方言';
    const docs = [];
    const refs = [];
    const HARD_FAIL = new Set(['CLI_NOT_CONFIGURED', 'CLI_NOT_INSTALLED', 'AUTH_REQUIRED', 'QUOTA_EXCEEDED', 'RATE_LIMITED']);

    const r1 = await runCli(['search', 'zhihu', '--query', term + ' ' + hint + ' 意思', '--count', '6'], 30000);
    if (r1.ok) {
      for (const it of r1.items) {
        if (!it || typeof it !== 'object') continue;
        const doc = { text: String(it.ContentText || ''), title: clean(it.Title), url: String(it.Url || ''), from: '知乎' };
        docs.push(doc);
        if (doc.title || doc.url) refs.push({ title: doc.title || doc.url, url: doc.url, from: '知乎' });
      }
    } else if (HARD_FAIL.has(r1.code)) {
      return { ok: false, code: r1.code, message: r1.message };
    }

    const r2 = await runCli(['search', 'global', '--query', term + ' ' + hint + ' 什么意思', '--count', '10'], 35000);
    if (r2.ok) {
      for (const it of r2.items) {
        if (!it || typeof it !== 'object') continue;
        const doc = { text: String(it.ContentText || ''), title: clean(it.Title), url: String(it.Url || ''), from: '全网' };
        docs.push(doc);
        if (doc.title || doc.url) refs.push({ title: doc.title || doc.url, url: doc.url, from: '全网' });
      }
    }

    if (!r1.ok && !r2.ok) {
      return { ok: false, code: r1.code || r2.code, message: r1.message || r2.message };
    }

    const senses = harvestSenses(term, docs);
    return { ok: true, senses, refs: refs.slice(0, 8), docCount: docs.length };
  })();

  inFlightLookup.set(inflightKey, task);
  try {
    return await task;
  } finally {
    inFlightLookup.delete(inflightKey);
  }
}

/* ---------------- 千问 TTS（DashScope）+ edge-tts 合成 ---------------- */

async function synthByQwen(text, lang, outBasePath, modelOverride) {
  if (!HAS_QWEN_TTS) return null;
  const model = (modelOverride || QWEN_TTS_MODEL).trim();
  const voice = QWEN_VOICES[lang] || QWEN_VOICES.mandarin;
  const isV31Speech = /3\.1|speech|cosyvoice/i.test(model) && !/^qwen3-tts/i.test(model);
  const isInstruct = /instruct/i.test(model);

  let endpoint, payload;
  if (isV31Speech) {
    endpoint = `${DASHSCOPE_BASE_URL}/api/v1/services/audio/tts/SpeechSynthesizer`;
    const hints = lang === 'cantonese' ? ['zh-yue'] : (lang === 'henan' ? ['zh-ha'] : undefined);
    payload = {
      model,
      input: Object.assign({
        text,
        voice,
        format: 'mp3',
        sample_rate: 24000
      }, hints ? { language_hints: hints } : {})
    };
  } else {
    // 标准通义千问 qwen3-tts-flash / qwen3-tts-instruct-flash 多模态语音生成接口
    endpoint = `${DASHSCOPE_BASE_URL}/api/v1/services/aigc/multimodal-generation/generation`;
    const inputObj = {
      text,
      voice,
      language_type: 'Chinese'
    };
    if (isInstruct && QWEN_DIALECT_INSTRUCTIONS[lang]) {
      inputObj.instructions = QWEN_DIALECT_INSTRUCTIONS[lang];
      inputObj.optimize_instructions = true;
    }
    payload = { model, input: inputObj };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 30000);
  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${DASHSCOPE_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload),
      signal: ac.signal
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data) {
      console.warn('千问 TTS 请求失败:', model, resp.status, data && (data.message || data.code));
      if (isInstruct && !modelOverride) {
        return await synthByQwen(text, lang, outBasePath, 'qwen3-tts-flash');
      }
      return null;
    }

    const audioObj = data.output && data.output.audio;
    let buf = null;
    let ext = '.wav';

    if (audioObj && audioObj.data) {
      buf = Buffer.from(audioObj.data, 'base64');
      ext = (buf.slice(0, 4).toString('ascii') === 'RIFF') ? '.wav' : '.mp3';
    } else if (audioObj && audioObj.url) {
      const audioResp = await fetch(audioObj.url, { signal: ac.signal });
      if (!audioResp.ok) {
        console.warn('千问音频下载失败:', audioResp.status);
        return null;
      }
      const ctype = (audioResp.headers.get('content-type') || '').toLowerCase();
      buf = Buffer.from(await audioResp.arrayBuffer());
      if (ctype.includes('mpeg') || ctype.includes('mp3') || /\.mp3(\?|$)/i.test(audioObj.url)) ext = '.mp3';
      else if (buf.slice(0, 4).toString('ascii') === 'RIFF') ext = '.wav';
      else ext = '.mp3';
    } else {
      console.warn('千问 TTS 未返回音频字段:', JSON.stringify(data).slice(0, 240));
      return null;
    }

    if (!buf || buf.length < 500) return null;
    const finalFile = outBasePath + ext;
    const tmpFile = `${finalFile}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpFile, buf);
    fs.renameSync(tmpFile, finalFile);
    return { file: finalFile, provider: 'qwen', voice };
  } catch (e) {
    console.warn('千问 TTS 异常:', e.message);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function synthByEdgeTts(text, lang, outFile) {
  const voice = lang === 'cantonese' ? 'zh-HK-HiuMaanNeural' : 'zh-CN-XiaoxiaoNeural';
  const tmp = `${outFile}.tmp.${process.pid}.${Date.now()}`;
  return new Promise((resolve) => {
    execFile(
      EDGE_TTS_CMD.bin,
      [...EDGE_TTS_CMD.prefix, '--voice', voice, '--rate=-5%', '--text', text, '--write-media', tmp],
      { timeout: 45000, maxBuffer: 4 * 1024 * 1024 },
      (err) => {
        try {
          if (!err && fs.existsSync(tmp) && fs.statSync(tmp).size > 500) {
            fs.renameSync(tmp, outFile);
            return resolve({ file: outFile, provider: 'edge-tts', voice });
          }
        } catch (_) {}
        try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
        resolve(null);
      }
    );
  });
}

/* ---------------- HTTP 工具与路由 ---------------- */

function send(res, code, obj) {
  if (res.headersSent) return;
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        return reject(Object.assign(new Error('BODY_TOO_LARGE'), { status: 413 }));
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = JSON.parse(raw || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return reject(Object.assign(new Error('INVALID_JSON'), { status: 400 }));
        }
        resolve(parsed);
      } catch (e) {
        reject(Object.assign(new Error('INVALID_JSON'), { status: 400 }));
      }
    });
    req.on('error', (err) => reject(err));
  });
}

async function handleLookup(url, res) {
  const rawTerm = (url.searchParams.get('q') || '').trim();
  const rawLang = (url.searchParams.get('lang') || 'henan').trim();
  const lang = ALLOWED_LANGS.has(rawLang) ? rawLang : 'henan';
  if (!rawTerm) return send(res, 400, { error: 'EMPTY_QUERY', message: '没有要查的词' });
  if (Array.from(rawTerm).length > 60) {
    return send(res, 400, { error: 'QUERY_TOO_LONG', message: '查询内容过长，请按短词查询' });
  }

  const local = lookupLocal(rawTerm, lang);
  if (local) {
    return send(res, 200, {
      term: rawTerm, lang, hit: 'local', source: local.source,
      senses: local.senses, refs: local.refs || [],
      learnedAt: local.learnedAt || null,
      multi: local.senses.length > 1,
      adviceCode: local.adviceCode || '',
      advice: local.advice || ''
    });
  }

  const cleanTerm = normalizeTerm(rawTerm);
  if (!cleanTerm) {
    return send(res, 200, { term: rawTerm, lang, hit: 'none', senses: [], refs: [], message: '' });
  }

  const online = await lookupOnline(cleanTerm, lang);
  if (!online.ok) {
    return send(res, 200, {
      term: rawTerm, lang, hit: 'none', failed: true,
      code: online.code, message: online.message, senses: []
    });
  }

  if (!online.senses.length) {
    return send(res, 200, {
      term: rawTerm, lang, hit: 'none', senses: [], refs: online.refs,
      message: '网上找到了相关资料，但没有能直接采信的释义。'
    });
  }

  const entrySenses = online.senses.slice(0, 5).map((s) => ({
    meaning: s.meaning,
    note: '',
    evidence: s.refs.length >= 2 ? (s.refs.length + ' 篇来源互证') : '只有 1 篇来源提到，还没核实',
    confirmed: s.refs.length >= 2,
    refs: s.refs.slice(0, 4)
  }));

  const senseRefsMap = new Map();
  for (const s of online.senses.slice(0, 5)) {
    for (const r of s.refs) {
      const k = r.url || r.title;
      if (k && !senseRefsMap.has(k)) senseRefsMap.set(k, r);
    }
  }
  const mergedRefs = Array.from(senseRefsMap.values());
  const finalRefs = (mergedRefs.length ? mergedRefs : online.refs).slice(0, 6);

  const entries = Object.assign(Object.create(null), learnedStore.data.entries);
  entries[lang + '|' + cleanTerm] = {
    term: cleanTerm, lang, senses: entrySenses,
    at: new Date().toISOString().slice(0, 19).replace('T', ' '),
    refs: finalRefs
  };
  const saved = learnedStore.commit({ ...learnedStore.data, entries });
  const adv = computeAdvice(entrySenses);

  send(res, 200, {
    term: rawTerm, lang, hit: 'online', senses: entrySenses, refs: finalRefs,
    stored: saved, docCount: online.docCount,
    multi: entrySenses.length > 1,
    adviceCode: adv.adviceCode,
    advice: adv.advice
  });
}

async function handlePostContrib(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) {
    return send(res, e.status || 400, { error: e.message || 'INVALID_BODY', message: '提交的数据格式有误' });
  }
  const lang = String(body.lang || '').trim();
  const term = clean(body.term || body.d || '');
  const meaning = clean(body.meaning || body.m || '');
  const note = clean(body.note || '').slice(0, 120);

  if (!ALLOWED_LANGS.has(lang)) return send(res, 400, { error: 'INVALID_LANG', message: '请选择有效的方言' });
  if (!term || Array.from(term).length > 20) return send(res, 400, { error: 'INVALID_TERM', message: '方言词长度需在 1～20 字之间' });
  if (!meaning || Array.from(meaning).length > 40) return send(res, 400, { error: 'INVALID_MEANING', message: '普通话意思长度需在 1～40 字之间' });

  const normIn = foldVariants(normalizeTerm(term));
  if (!normIn) return send(res, 400, { error: 'INVALID_TERM', message: '请输入有效的方言词' });

  const baseList = (baseDict.dict && Array.isArray(baseDict.dict[lang])) ? baseDict.dict[lang] : [];
  if (baseList.some((e) => foldVariants(normalizeTerm(e.d)) === normIn)) {
    return send(res, 409, { error: 'ALREADY_IN_BASE', message: '基础词库里已经有这个词了' });
  }
  if (contribStore.data.entries.some((e) => e.lang === lang && foldVariants(normalizeTerm(e.d)) === normIn)) {
    return send(res, 409, { error: 'ALREADY_IN_CONTRIB', message: '大家已经添过这个词了' });
  }

  const item = {
    id: 'c_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'),
    lang,
    d: term,
    m: meaning,
    note,
    cat: '乡音共创',
    src: '用户补充 · 待核实',
    userAdded: true,
    createdAt: new Date().toISOString().slice(0, 19).replace('T', ' ')
  };
  const entries = [item, ...contribStore.data.entries].slice(0, 500);
  const saved = contribStore.commit({ ...contribStore.data, entries });
  return send(res, 201, { ok: true, saved, entry: item });
}

async function handlePostFeedback(req, res) {
  let body;
  try { body = await readJsonBody(req); } catch (e) {
    return send(res, e.status || 400, { error: e.message || 'INVALID_BODY', message: '提交的数据格式有误' });
  }
  const kind = ALLOWED_FEEDBACK_KINDS.has(String(body.kind || '')) ? String(body.kind) : 'bug';
  const message = clean(body.message || '');
  const screen = clean(body.screen || '').slice(0, 40);
  const lang = clean(body.lang || '').slice(0, 20);
  const sampleText = clean(body.sampleText || '').slice(0, 120);

  if (Array.from(message).length < 2 || Array.from(message).length > 500) {
    return send(res, 400, { error: 'INVALID_MESSAGE', message: '反馈内容请在 2～500 字之间' });
  }

  const item = {
    id: 'fb_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'),
    kind,
    message,
    screen,
    lang,
    sampleText,
    createdAt: new Date().toISOString().slice(0, 19).replace('T', ' ')
  };
  const items = [item, ...feedbackStore.data.items].slice(0, 500);
  const saved = feedbackStore.commit({ ...feedbackStore.data, items });
  return send(res, 201, { ok: true, saved, item });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.aiff': 'audio/aiff'
};

function serveAudioFile(req, res, filePath, extraHeaders = {}) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (e) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('找不到音频');
  }
  const total = stat.size;
  const mime = MIME[path.extname(filePath).toLowerCase()] || 'audio/mpeg';
  const range = req.headers.range;

  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!m) {
      res.writeHead(416, { 'content-range': `bytes */${total}` });
      return res.end();
    }
    const start = m[1] ? parseInt(m[1], 10) : 0;
    const end = m[2] ? Math.min(parseInt(m[2], 10), total - 1) : total - 1;
    if (isNaN(start) || isNaN(end) || start > end || start >= total) {
      res.writeHead(416, { 'content-range': `bytes */${total}` });
      return res.end();
    }
    res.writeHead(206, Object.assign({
      'content-type': mime,
      'content-length': end - start + 1,
      'content-range': `bytes ${start}-${end}/${total}`,
      'accept-ranges': 'bytes',
      'cache-control': 'public, max-age=31536000'
    }, extraHeaders));
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
    return stream.pipe(res);
  }

  res.writeHead(200, Object.assign({
    'content-type': mime,
    'content-length': total,
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=31536000'
  }, extraHeaders));
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => { if (!res.writableEnded) res.destroy(); });
  stream.pipe(res);
}

const inFlightTTS = new Map();
let activeTTSJobs = 0;
const MAX_CONCURRENT_TTS = 3;

function findCachedAudio(basePath) {
  for (const ext of ['.wav', '.mp3']) {
    const p = basePath + ext;
    if (fs.existsSync(p) && fs.statSync(p).size > 500) return p;
  }
  return null;
}

async function handleTTS(req, url, res) {
  const rawText = (url.searchParams.get('text') || '').trim();
  const chars = Array.from(rawText);
  if (!chars.length) return send(res, 400, { error: 'EMPTY_TEXT', message: '没有要朗读的文本' });
  if (chars.length > 300) return send(res, 400, { error: 'TEXT_TOO_LONG', message: '单次朗读不超过 300 字' });

  const text = chars.join('');
  const rawLang = (url.searchParams.get('lang') || 'mandarin').trim();
  const lang = ALLOWED_TTS_LANGS.has(rawLang) ? rawLang : 'mandarin';

  try { fs.mkdirSync(TTS_CACHE, { recursive: true }); } catch (_) {}

  // 1) 若已配置千问 API Key，优先使用千问 TTS 并按 model|voice|lang|text 落盘缓存
  if (HAS_QWEN_TTS) {
    const qVoice = QWEN_VOICES[lang] || QWEN_VOICES.mandarin;
    const qKey = 'qwen_' + crypto.createHash('sha1').update(`${QWEN_TTS_MODEL}|${qVoice}|${lang}|${text}`).digest('hex').slice(0, 16);
    const qBase = path.join(TTS_CACHE, qKey);
    const cached = findCachedAudio(qBase);
    if (cached) {
      return serveAudioFile(req, res, cached, { 'x-tts-provider': 'qwen', 'x-tts-voice': qVoice });
    }

    let job = inFlightTTS.get(qKey);
    if (!job) {
      if (activeTTSJobs >= MAX_CONCURRENT_TTS) {
        return send(res, 503, { error: 'TTS_BUSY', message: '语音合成正忙，请稍后再试' });
      }
      activeTTSJobs++;
      job = synthByQwen(text, lang, qBase).finally(() => {
        activeTTSJobs = Math.max(0, activeTTSJobs - 1);
        inFlightTTS.delete(qKey);
      });
      inFlightTTS.set(qKey, job);
    }
    const qRes = await job;
    if (qRes && qRes.file && fs.existsSync(qRes.file)) {
      return serveAudioFile(req, res, qRes.file, { 'x-tts-provider': 'qwen', 'x-tts-voice': qRes.voice });
    }
    // 千问超时或限流时，平滑降级到 edge-tts，不让用户无声
  }

  // 2) 降级 / 默认：edge-tts 神经嗓音 + 缓存
  const edgeVoice = lang === 'cantonese' ? 'zh-HK-HiuMaanNeural' : 'zh-CN-XiaoxiaoNeural';
  const eKey = crypto.createHash('sha1').update(`${edgeVoice}|-5%|${text}`).digest('hex').slice(0, 16);
  const eFile = path.join(TTS_CACHE, eKey + '.mp3');
  if (fs.existsSync(eFile) && fs.statSync(eFile).size > 500) {
    return serveAudioFile(req, res, eFile, { 'x-tts-provider': 'edge-tts', 'x-tts-voice': edgeVoice });
  }

  let job = inFlightTTS.get(eKey);
  if (!job) {
    if (activeTTSJobs >= MAX_CONCURRENT_TTS) {
      return send(res, 503, { error: 'TTS_BUSY', message: '语音合成正忙，请稍后再试' });
    }
    activeTTSJobs++;
    job = synthByEdgeTts(text, lang, eFile).finally(() => {
      activeTTSJobs = Math.max(0, activeTTSJobs - 1);
      inFlightTTS.delete(eKey);
    });
    inFlightTTS.set(eKey, job);
  }
  const eRes = await job;
  if (!eRes || !eRes.file || !fs.existsSync(eRes.file)) {
    return send(res, 502, { error: 'TTS_FAILED', message: '这次合成没成功' });
  }
  return serveAudioFile(req, res, eRes.file, { 'x-tts-provider': 'edge-tts', 'x-tts-voice': eRes.voice });
}

// 严格白名单静态资源：仅开放首页 HTML、配图、预生成词条语音索引与音频
function resolvePublicFile(pathname) {
  let rel;
  try { rel = decodeURIComponent(pathname); } catch (e) { return { status: 400 }; }
  if (rel === '/' || rel === '/index.html') return { status: 200, file: PUBLIC_INDEX_HTML };

  const normalized = path.posix.normalize(rel);
  if (
    normalized === '/server.mjs' ||
    normalized === '/lookup-server.mjs' ||
    normalized.startsWith('/src/') ||
    normalized.startsWith('/.') ||
    normalized.startsWith('/assets/audio/tts')
  ) {
    return { status: 403 };
  }

  if (normalized === '/assets/audio/index.json') {
    return { status: 200, file: PUBLIC_AUDIO_INDEX };
  }
  if (/^\/assets\/img\/[a-zA-Z0-9._-]+\.(jpg|jpeg|png|svg)$/.test(normalized)) {
    return { status: 200, file: path.join(PUBLIC_IMG_DIR, path.posix.basename(normalized)) };
  }
  if (/^\/assets\/audio\/lex\/[a-f0-9]{16}\.(mp3|m4a)$/.test(normalized)) {
    return { status: 200, file: path.join(PUBLIC_LEX_DIR, path.posix.basename(normalized)) };
  }
  return { status: 403 };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'POST') {
      if (url.pathname === '/api/contrib') return await handlePostContrib(req, res);
      if (url.pathname === '/api/feedback') return await handlePostFeedback(req, res);
      return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return send(res, 405, { error: 'METHOD_NOT_ALLOWED' });
    }

    if (url.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (url.pathname === '/api/lookup') return await handleLookup(url, res);
    if (url.pathname === '/api/tts') return await handleTTS(req, url, res);

    if (url.pathname === '/api/tts/status') {
      // 只告知前端当前启用的模型与音色名，绝不回传 API Key
      return send(res, 200, {
        provider: HAS_QWEN_TTS ? 'qwen' : 'edge-tts',
        model: HAS_QWEN_TTS ? QWEN_TTS_MODEL : 'edge-tts',
        voices: HAS_QWEN_TTS ? QWEN_VOICES : {
          mandarin: 'zh-CN-XiaoxiaoNeural',
          cantonese: 'zh-HK-HiuMaanNeural'
        }
      });
    }

    if (url.pathname === '/api/contrib') {
      return send(res, 200, { entries: contribStore.data.entries });
    }

    if (url.pathname === '/api/feedback') {
      return send(res, 200, { items: feedbackStore.data.items.slice(0, 20), total: feedbackStore.data.items.length });
    }

    if (url.pathname === '/api/stats') {
      const counts = {};
      for (const lg of Object.keys(baseDict.dict || {})) counts[lg] = baseDict.dict[lg].length;
      const learnedByLang = {};
      for (const k of Object.keys(learnedStore.data.entries)) {
        const lg = k.split('|')[0];
        learnedByLang[lg] = (learnedByLang[lg] || 0) + 1;
      }
      return send(res, 200, {
        base: counts,
        learned: learnedByLang,
        total: Object.keys(learnedStore.data.entries).length,
        contrib: contribStore.data.entries.length,
        feedback: feedbackStore.data.items.length,
        ttsProvider: HAS_QWEN_TTS ? 'qwen' : 'edge-tts'
      });
    }

    const resolved = resolvePublicFile(url.pathname);
    if (resolved.status === 400) {
      res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('请求路径格式错误');
    }
    if (resolved.status === 403) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('forbidden');
    }

    const file = resolved.file;
    if (!fs.existsSync(file)) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('找不到文件');
    }
    const realFile = fs.realpathSync(file);
    if (realFile !== REAL_ROOT && !realFile.startsWith(REAL_ROOT + path.sep)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('forbidden');
    }

    const audioExt = path.extname(realFile).toLowerCase();
    if (audioExt === '.mp3' || audioExt === '.m4a' || audioExt === '.wav') {
      return serveAudioFile(req, res, realFile);
    }

    fs.readFile(realFile, (err, data) => {
      if (err) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        return res.end('找不到文件');
      }
      const ext = path.extname(realFile).toLowerCase();
      res.writeHead(200, {
        'content-type': MIME[ext] || 'application/octet-stream',
        'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
      });
      res.end(req.method === 'HEAD' ? undefined : data);
    });
  } catch (err) {
    console.error('请求处理异常:', err);
    if (!res.headersSent) send(res, 500, { error: 'INTERNAL_ERROR', message: '服务器处理请求时出错' });
  }
});

const argPort = (() => {
  const i = process.argv.indexOf('--port');
  const p = i > -1 ? parseInt(process.argv[i + 1], 10) : 8787;
  return Number.isInteger(p) && p >= 0 && p <= 65535 ? p : 8787;
})();

server.listen(argPort, '127.0.0.1', () => {
  const actualPort = server.address().port;
  const learnedCount = Object.keys(learnedStore.data.entries).length;
  console.log('家乡话词典后端： http://127.0.0.1:' + actualPort + '/');
  console.log('基础词库：' + Object.keys(baseDict.dict || {}).map((k) => k + ' ' + baseDict.dict[k].length).join('、'));
  console.log('已学词条：' + learnedCount + ' 条 · 用户共创：' + contribStore.data.entries.length + ' 条 · 反馈：' + feedbackStore.data.items.length + ' 条');
  if (HAS_QWEN_TTS) {
    console.log('语音合成：千问语音模型已启用（' + QWEN_TTS_MODEL + ' · 普通话 ' + QWEN_VOICES.mandarin + ' / 粤语 ' + QWEN_VOICES.cantonese + ' / 闽南近亲 ' + QWEN_VOICES.teochew + '，凭据仅留在后端）');
  } else {
    console.log('语音合成：当前走预生成 / edge-tts 神经嗓音。如需启用千问语音大模型：DASHSCOPE_API_KEY=sk-xxx node server.mjs');
  }
  if (HAS_CLI) {
    console.log('联网查词：已启用（凭据保存在后端进程，不会下发到页面）');
  } else {
    console.log('联网查词：未配置，只用本地词库。如需启用：ZHIHU_CLI=/path/to/run.sh node server.mjs');
  }
});
