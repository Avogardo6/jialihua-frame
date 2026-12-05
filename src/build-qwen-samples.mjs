#!/usr/bin/env node
/**
 * 批量通过本机千问 TTS 后端预生成黑客松演示样例音频（含三种方言原声与普通话译文），
 * 并用 macOS afconvert 压成轻量 AAC (.m4a) 写入 assets/audio/lex/ 与 index.json，
 * 让单文件离线演示版（家乡话-演示版.html）脱离后端也能直接播放真实千问语音！
 */
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(__dirname);
const LEX_DIR = path.join(ROOT, 'assets/audio/lex');
const INDEX_FILE = path.join(ROOT, 'assets/audio/index.json');
const SERVER_URL = process.env.TTS_SERVER || 'http://127.0.0.1:8799';

const SAMPLES = [
  // 1) 翻译屏全部 9 条内置方言样例句（点击「听方言」直接播真实千问方言！）
  ['henan', '夜个后晌俺去街上了'],
  ['henan', '这衣裳俺穿着不得劲'],
  ['henan', '你夜黑家咋没来'],
  ['cantonese', '我琴日唔舒服，冇返工'],
  ['cantonese', '佢哋听日过嚟食饭'],
  ['cantonese', '呢件衫几平，我买咗两件'],
  ['teochew', '伊昨日转厝了'],
  ['teochew', '汝底时来只块'],
  ['teochew', '孥仔无食饭，一屑仔攰'],

  // 2) 对应 9 条普通话译文整句（点结果小喇叭直接播千问温柔女声 Serena！）
  ['mandarin', '昨天下午我去街上了'],
  ['mandarin', '这衣裳我穿着不舒服'],
  ['mandarin', '你昨天晚上怎么没来'],
  ['mandarin', '我昨天不舒服，没有返工'],
  ['mandarin', '他们明天过来吃饭'],
  ['mandarin', '呢件衫挺便宜，我买了两件'],
  ['mandarin', '他昨日回家了'],
  ['mandarin', '你什么时候来这里'],
  ['mandarin', '孩子没有吃饭，一屑仔攰'],

  // 3) 普通话 → 方言 3 条内置样例在三方言下的朗读结果
  ['henan', '他夜个回家了'],
  ['henan', '俺这两天不得劲'],
  ['henan', '恁啥时候过来吃饭'],
  ['cantonese', '佢琴日回家咗'],
  ['cantonese', '我这两天唔舒服'],
  ['cantonese', '你什么时候过嚟食饭'],
  ['teochew', '伊昨天转厝了'],
  ['teochew', '我这两天毋舒服'],
  ['teochew', '汝底时过来食饭'],

  // 4) 高频代表词（词库页 + 翻译逐词对照点击「听方言」秒播）
  ['henan', '夜黑家'],
  ['henan', '不得劲'],
  ['henan', '得劲'],
  ['henan', '中不中'],
  ['henan', '夜个'],
  ['henan', '后晌'],
  ['cantonese', '唔该'],
  ['cantonese', '听日'],
  ['cantonese', '睇医生'],
  ['cantonese', '唔舒服'],
  ['cantonese', '佢哋'],
  ['cantonese', '琴日'],
  ['teochew', '转厝'],
  ['teochew', '胶己人'],
  ['teochew', '底时'],
  ['teochew', '老大人'],
  ['teochew', '伊'],
  ['teochew', '汝']
];

function keyOf(lang, text) {
  return crypto.createHash('sha1').update(lang + '|' + text).digest('hex').slice(0, 16);
}

async function synthOne(lang, text) {
  const k = keyOf(lang, text);
  const outM4a = path.join(LEX_DIR, k + '.m4a');
  const tmpWav = path.join('/tmp', `qwen_sample_${k}.wav`);
  const tmpM4a = outM4a + '.tmp.m4a';

  const url = `${SERVER_URL}/api/tts?text=${encodeURIComponent(text)}&lang=${encodeURIComponent(lang)}`;
  const r = await fetch(url);
  const provider = r.headers.get('x-tts-provider') || '';
  if (!r.ok || provider !== 'qwen') {
    throw new Error(`Expected qwen 200 for [${lang}] ${text}, got ${r.status} provider=${provider}`);
  }
  const buf = Buffer.from(await r.arrayBuffer());
  fs.writeFileSync(tmpWav, buf);

  // 用 macOS afconvert 转为紧凑 48kbps AAC (.m4a)
  execFileSync('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', '-b', '48000', tmpWav, tmpM4a]);
  fs.renameSync(tmpM4a, outM4a);
  try { fs.unlinkSync(tmpWav); } catch (_) {}
  return { k, file: k + '.m4a', voice: r.headers.get('x-tts-voice') || '', bytes: fs.statSync(outM4a).size };
}

async function main() {
  const index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  let ok = 0, skipped = 0;

  for (let i = 0; i < SAMPLES.length; i++) {
    const [lang, text] = SAMPLES[i];
    const k = keyOf(lang, text);
    const existing = index[k];
    if (existing && existing.provider === 'qwen' && fs.existsSync(path.join(LEX_DIR, existing.file))) {
      skipped++;
      continue;
    }
    try {
      const res = await synthOne(lang, text);
      index[k] = { lang, text, file: res.file, provider: 'qwen', voice: res.voice };
      ok++;
      console.log(`  [${i + 1}/${SAMPLES.length}] ✓ ${lang.padEnd(9)} (${res.voice}) ${text} -> ${(res.bytes / 1024).toFixed(1)} KB`);
    } catch (e) {
      console.error(`  [${i + 1}/${SAMPLES.length}] ✗ ${lang} ${text}:`, e.message);
    }
    if ((i + 1) % 6 === 0) {
      fs.writeFileSync(INDEX_FILE, JSON.stringify(index, null, 0), 'utf8');
    }
  }

  const tmpIdx = INDEX_FILE + '.tmp';
  fs.writeFileSync(tmpIdx, JSON.stringify(index, null, 0), 'utf8');
  fs.renameSync(tmpIdx, INDEX_FILE);
  console.log(`\nDone! Generated ${ok} Qwen clips (skipped ${skipped}), total index entries: ${Object.keys(index).length}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
