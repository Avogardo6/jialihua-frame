#!/usr/bin/env python3
"""
Build a single-file demo HTML.

Inlines every image and audio clip (MP3 & Qwen AAC/M4A dialect showcase clips)
as base64 so the result opens by double-click, with no server and no network.
Flips IS_DEMO = true so backend-dependent features degrade honestly.

Usage:
    python3 src/build-demo.py                       # -> ~/Desktop/家乡话-演示版.html
    python3 src/build-demo.py --out demo.html       # custom path
"""
import argparse
import base64
import json
import os
import re

BASE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMAGES = ['hero-family', 'lang-henan', 'lang-cantonese',
          'lang-teochew', 'role-self', 'role-helper']


def read_b64(path):
    with open(path, 'rb') as f:
        return base64.b64encode(f.read()).decode()


def replace_once(html, old, new, label):
    if old not in html:
        raise SystemExit(f'build-demo assertion failed: anchor not found for {label}')
    return html.replace(old, new, 1)


def mime_for(filename):
    ext = os.path.splitext(filename)[1].lower()
    if ext == '.m4a':
        return 'audio/mp4'
    if ext == '.wav':
        return 'audio/wav'
    return 'audio/mpeg'


def build(out_path):
    html = open(os.path.join(BASE, 'index.html'), encoding='utf-8').read()

    # 1. Verify and inline all images
    img_lines = []
    for name in IMAGES:
        p = os.path.join(BASE, 'assets/img', name + '.jpg')
        if not os.path.exists(p):
            raise SystemExit(f'Missing required image asset: {p}')
        ref = "'assets/img/%s.jpg'" % name
        if ref not in html:
            raise SystemExit(f'Expected image reference not found in index.html: {ref}')
        html = html.replace(ref, "DEMO_IMG['%s']" % name)
        img_lines.append("    '%s': 'data:image/jpeg;base64,%s'" % (name, read_b64(p)))

    # 2. Verify and inline all pre-generated clips (MP3 + Qwen M4A showcase clips)
    index_path = os.path.join(BASE, 'assets/audio/index.json')
    if not os.path.exists(index_path):
        raise SystemExit(f'Missing audio index: {index_path}')
    index = json.load(open(index_path, encoding='utf-8'))
    lex = os.path.join(BASE, 'assets/audio/lex')
    audio_lines = []
    meta_lines = []
    qwen_count = 0
    for key, entry in index.items():
        p = os.path.join(lex, entry['file'])
        if not os.path.exists(p):
            raise SystemExit(f'Missing indexed audio clip: {p}')
        mime = mime_for(entry['file'])
        prov = entry.get('provider', 'edge-tts')
        if prov == 'qwen':
            qwen_count += 1
        audio_lines.append("    '%s': 'data:%s;base64,%s'" % (key, mime, read_b64(p)))
        meta_lines.append("    '%s': { file: '%s', provider: '%s' }" % (key, key, prov))

    block = ("  var DEMO_IMG = {\n" + ",\n".join(img_lines) + "\n  };\n\n"
             "  var DEMO_AUDIO = {\n" + ",\n".join(audio_lines) + "\n  };\n\n"
             "  var DEMO_AUDIO_META = {\n" + ",\n".join(meta_lines) + "\n  };\n")

    # Inject inside the IIFE and flip explicit IS_DEMO flag
    html = replace_once(
        html,
        "(function () {\n  'use strict';\n\n  var IS_DEMO = false;",
        "(function () {\n  'use strict';\n\n  var IS_DEMO = true;\n\n" + block,
        'IIFE + IS_DEMO'
    )

    # 3. Synchronous inlined audio index (zero fetch)
    html = replace_once(
        html,
        "  var AUDIO_INDEX = null;     // { key: {lang, text, file} }",
        "  var AUDIO_INDEX = DEMO_AUDIO_META;",
        'AUDIO_INDEX'
    )

    html = replace_once(
        html,
        """  function loadAudioIndex() {
    if (AUDIO_INDEX) return Promise.resolve(AUDIO_INDEX);
    if (AUDIO_INDEX_PROMISE) return AUDIO_INDEX_PROMISE;
    AUDIO_INDEX_PROMISE = fetch('assets/audio/index.json')
      .then(function (r) { if (!r.ok) throw new Error('http'); return r.json(); })
      .then(function (d) { AUDIO_INDEX = d || {}; AUDIO_INDEX_PROMISE = null; return AUDIO_INDEX; })
      .catch(function () { AUDIO_INDEX_PROMISE = null; return null; });
    return AUDIO_INDEX_PROMISE;
  }""",
        "  function loadAudioIndex() { return Promise.resolve(AUDIO_INDEX); }",
        'loadAudioIndex'
    )

    html = replace_once(
        html,
        "      src: 'assets/audio/lex/' + AUDIO_INDEX[k].file,",
        "      src: DEMO_AUDIO[k] || null,",
        'getPrebuiltMeta'
    )

    # 4. Demo title
    html = replace_once(
        html,
        '<title>家乡话 · 方言转普通话</title>',
        '<title>家乡话 · 方言转普通话（演示版）</title>',
        'title'
    )

    # Post-build sanity checks: zero external assets/ references left
    leftover = re.findall(r"['\"]assets/", html)
    if leftover:
        raise SystemExit(f'Unreplaced asset references remain in demo HTML: {leftover}')

    os.makedirs(os.path.dirname(os.path.abspath(out_path)), exist_ok=True)
    open(out_path, 'w', encoding='utf-8').write(html)
    size = os.path.getsize(out_path) / 1024 / 1024
    print('wrote %s  (%.2f MB)' % (out_path, size))
    print('  images inlined: %d' % len(img_lines))
    print('  audio clips inlined: %d (Qwen dialect/showcase clips: %d)' % (len(audio_lines), qwen_count))


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default=os.path.join(
        os.path.expanduser('~'), 'Desktop', '家乡话-演示版.html'))
    args = ap.parse_args()
    build(args.out)
