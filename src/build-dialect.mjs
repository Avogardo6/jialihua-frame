import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(__dirname);
const layer1 = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/_layer1.json'), 'utf8'));
const lex = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/dialect-lex.json'), 'utf8'));
const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/app-data.json'), 'utf8'));

const LANGS = ['henan','cantonese','teochew'];
const CAP = 50;

// 分类优先级：长辈日常真正会说的词排在前面
const CAT_RANK = {
  '虚词': 1, '人称': 2, '称谓': 3, '常用': 4, '时间': 5,
  '动作': 6, '状态': 7, '疑问': 8, '程度': 9, '方位': 10,
  '身体': 11, '饮食': 12, '衣物': 13, '器物': 14, '天气': 15,
  '俚语': 16, '术语': 17, '句子': 30, '提示': 31
};

// 长辈场景里最要紧的词：看病、冷暖、累不累，必须进库
const MUST_KEEP = new Set([
  '唔舒服','睇医生','攰','好冻','唔该','对唔住','早唞','过嚟','饮','瞓','睇','入嚟','即刻','细','攰',
  '不得劲','得劲','中','不中','喝汤','摸瞎',
  '食','歇','转厝','着','免'
]);

// 旁支称谓降权：长辈日常用得少，让位给高频动作词
const DEPRIORITIZE = new Set(['契爸','契妈','细侬儿','后生女','人客','卖咸鸭蛋','水鱼']);

const out = { langs: LANGS, builtAt: '2026-11-26', cap: CAP, dict: {}, stats: {} };

for (const lg of LANGS) {
  const seen = new Set();
  const pool = [];

  // 词汇层：知乎预抓 + 原app潮汕语料
  for (const e of lex.entries) {
    if (e.lang !== lg) continue;
    const term = (e.term||'').trim();
    const man = (e.mandarin||'').trim();
    if (!term || !man || seen.has(term)) continue;
    seen.add(term);
    pool.push({
      d: term, m: man, cat: e.cat||'常用', src: e.src||'', note: e.note||'',
      kind: 'word', rank: MUST_KEEP.has(term) ? 0 : (DEPRIORITIZE.has(term) ? 25 : (CAT_RANK[e.cat] || 20))
    });
  }

  // 原app术语层：九个案例里的词条解释（上一代知识库，保留）
  for (const [dia, v] of Object.entries(layer1[lg]||{})) {
    const term = dia.trim();
    if (!term || seen.has(term)) continue;
    if (v.kind !== 'gloss') continue;            // 只保留术语，长句对不进压缩库
    if (term.length > 12) continue;              // 过长的释义句不适合做词条
    seen.add(term);
    pool.push({
      d: term, m: v.mandarin, cat: '术语', src: v.source||'原app', note: '',
      kind: 'gloss', rank: CAT_RANK['术语']
    });
  }

  // 排序：必留词 → 分类优先级 → 词条短的优先（短词命中率高）
  pool.sort((a,b) => (a.rank - b.rank) || (a.d.length - b.d.length));
  const list = pool.slice(0, CAP);

  out.dict[lg] = list;
  out.stats[lg] = {
    kept: list.length,
    dropped: pool.length - list.length,
    words: list.filter(x=>x.kind==='word').length,
    gloss: list.filter(x=>x.kind==='gloss').length
  };
}

out.labels = {};
for (const l of app.languages) out.labels[l.id] = l.label;

const outPath = path.join(ROOT, 'src/dialect-dict.json');
fs.writeFileSync(outPath, JSON.stringify(out));
console.log('stats', JSON.stringify(out.stats,null,1));
console.log('bytes', fs.statSync(outPath).size);
