#!/usr/bin/env python3
"""
家乡话 · 词条音频预生成

用 edge-tts（微软神经嗓音）把本地词库的释义批量合成 mp3，随站点分发。
这样点朗读时是瞬时的、音质好的，且不依赖运行时联网。

用法：
    python3 src/build-audio.py            # 生成全部缺失的
    python3 src/build-audio.py --limit 20 # 只生成 20 条试试
    python3 src/build-audio.py --force    # 全部重生成
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DICT_FILE = os.path.join(BASE, 'src', 'dialect-dict.json')
OUT_DIR = os.path.join(BASE, 'assets', 'audio', 'lex')
INDEX_FILE = os.path.join(BASE, 'assets', 'audio', 'index.json')

VOICE = {'mandarin': 'zh-CN-XiaoxiaoNeural', 'cantonese': 'zh-HK-HiuMaanNeural'}
RATE = '+0%'


def resolve_cmd():
    home = os.path.expanduser('~')
    for p in (shutil.which('edge-tts'), os.path.join(home, '.local/bin/edge-tts')):
        if p and os.path.exists(p):
            return [p]
    for p in (shutil.which('uvx'), os.path.join(home, '.local/bin/uvx')):
        if p and os.path.exists(p):
            return [p, 'edge-tts']
    return ['uvx', 'edge-tts']


def key_of(lang, text):
    return hashlib.sha1((lang + '|' + text).encode('utf-8')).hexdigest()[:16]


def write_index_atomic(index):
    tmp = INDEX_FILE + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(index, f, ensure_ascii=False, indent=0)
    os.replace(tmp, INDEX_FILE)


def synth(cmd_prefix, text, lang, out_path):
    voice = VOICE.get(lang, VOICE['mandarin'])
    tmp_path = out_path + '.tmp.mp3'
    cmd = cmd_prefix + ['--voice', voice, '--rate', RATE, '--text', text, '--write-media', tmp_path]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=120)
    except subprocess.TimeoutExpired:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        return False, 'timeout'
    if r.returncode != 0 or not os.path.exists(tmp_path) or os.path.getsize(tmp_path) <= 1000:
        if os.path.exists(tmp_path):
            os.unlink(tmp_path)
        return False, (r.stderr or r.stdout or '')[-300:]
    os.replace(tmp_path, out_path)
    return True, ''


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--limit', type=int, default=0)
    ap.add_argument('--force', action='store_true')
    args = ap.parse_args()

    os.makedirs(OUT_DIR, exist_ok=True)
    cmd_prefix = resolve_cmd()

    index = {}
    if os.path.exists(INDEX_FILE):
        try:
            index = json.load(open(INDEX_FILE, encoding='utf-8'))
        except Exception:
            index = {}

    data = json.load(open(DICT_FILE, encoding='utf-8'))
    jobs = []
    seen_keys = set()
    for lang in ('henan', 'cantonese', 'teochew'):
        for e in data['dict'].get(lang, []):
            meaning = (e.get('m') or '').strip()
            if not meaning or len(meaning) > 40:
                continue
            k = key_of('mandarin', meaning)
            if k in seen_keys:
                continue
            seen_keys.add(k)
            out_file = os.path.join(OUT_DIR, k + '.mp3')
            if not args.force and k in index and os.path.exists(out_file) and os.path.getsize(out_file) > 1000:
                continue
            jobs.append((k, lang, meaning))

    if args.limit:
        jobs = jobs[:args.limit]

    print(f'待生成 {len(jobs)} 条（已去重）')
    ok = fail = 0
    for i, (k, lang, meaning) in enumerate(jobs, 1):
        out = os.path.join(OUT_DIR, k + '.mp3')
        good, err = synth(cmd_prefix, meaning, 'mandarin', out)
        if good:
            index[k] = {'lang': 'mandarin', 'src_lang': lang, 'text': meaning, 'file': k + '.mp3'}
            ok += 1
        else:
            fail += 1
            print(f'  ✗ [{lang}] {meaning[:16]}  {err[:100]}')
        if i % 10 == 0:
            print(f'  {i}/{len(jobs)}  成功 {ok} 失败 {fail}')
            write_index_atomic(index)

    write_index_atomic(index)
    print(f'完成：成功 {ok}，失败 {fail}，索引共 {len(index)} 条')
    print(f'输出目录：{OUT_DIR}')
    if fail > 0:
        sys.exit(1)


if __name__ == '__main__':
    main()
