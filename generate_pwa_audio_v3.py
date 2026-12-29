import argparse
import asyncio
import csv
import hashlib
import json
import re
import sys
import traceback
from datetime import datetime, timezone
from pathlib import Path

# 避免 Windows 預設 cp950 終端機印出 emoji / 中文時報錯
if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

BASE_DIR = Path(__file__).resolve().parent
VOCAB_CSV_PATH = BASE_DIR / "多益單字表_Vocabulary.csv"
GRAMMAR_CSV_PATH = BASE_DIR / "多益單字表_Grammar.csv"
CACHE_DIR = BASE_DIR / "_tts_cache"
AUDIO_DIR = BASE_DIR / "audio"
MANIFEST_PATH = AUDIO_DIR / "manifest.json"

# ==============================================================================
# PWA 獨立小 MP3 音檔產生器（純 edge-tts，免 pandas / 免 ffmpeg / 免 pydub）
#
# 常用指令：
#   python generate_pwa_audio.py --list-voices
#   python generate_pwa_audio.py --preview
#   python generate_pwa_audio.py                       （全量增量轉檔：單字＋例句＋文法）
#   python generate_pwa_audio.py --batch 10-多音字拆列  （只轉指定來源批次並合併 manifest）
#   python generate_pwa_audio.py --voice en-US-AndrewNeural --ex-voice en-US-AvaNeural
#   python generate_pwa_audio.py --clean               （全量同步並清掉舊的孤兒 MP3）
# ==============================================================================
EN_WORD_VOICE = "en-US-AndrewMultilingualNeural"   # 單字美式語音（可用 --list-voices 查看並替換）
EN_EXAMPLE_VOICE = ""                # 例句美式語音；留空 "" 代表與 EN_WORD_VOICE 相同
EN_WORD_RATE = "-10%"                # 單字語速（清晰字典感）
EN_EXAMPLE_RATE = "-5%"              # 例句語速（自然連貫）
EN_PITCH = "+0Hz"                    # 預設 "+0Hz" 可直接沿用舊版 _tts_cache 快取

# 選配：中文解釋／例句翻譯 MP3（搭 PWA 自動連播「單字×2 → 中文 → 例句 → 翻譯」）
INCLUDE_ZH_AUDIO = False             # 改 True 或執行時加 --with-zh 才會產出 zh_*.mp3 / ez_*.mp3
ZH_VOICE = "zh-TW-HsiaoChenNeural"   # 台灣中文語音（與 toeic_commute_edge_tts_v4.py 一致）
ZH_RATE = "+5%"
ZH_PITCH = "+0Hz"

# 與 Google Sheets 拆列／PWA 前端完全一致的多音字提示片語
ENABLE_SPOKEN_OVERRIDES = True
SPOKEN_WORD_OVERRIDES = {
    ("address", "n."): "the address",
    ("address", "v."): "to address",
    ("update", "n."): "an update",
    ("update", "v."): "to update",
    ("graduate", "n."): "a graduate",
    ("graduate", "v."): "to graduate",
    ("delegate", "n."): "a delegate",
    ("delegate", "v."): "to delegate",
    ("excess", "adj."): "excess baggage",
    ("excess", "n."): "in excess",
    ("resume", "n."): "a résumé",
    ("resume", "v."): "to resume",
}

# --preview 試聽候選語音（執行時自動比對當前 edge-tts 實際支援清單）
PREVIEW_CANDIDATE_VOICES = [
    "en-US-AriaNeural",
    "en-US-AndrewNeural",
    "en-US-AvaNeural",
    "en-US-JennyNeural",
    "en-US-GuyNeural",
    "en-US-BrianNeural",
    "en-US-EmmaNeural",
    "en-US-ChristopherNeural",
]
PREVIEW_TEXT = "The address. To address. A résumé. To resume. Please provide an update before production resumes tomorrow morning."

# 連線與重試參數
MAX_RETRIES = 5
RETRY_BASE_SEC = 1.5
REQUEST_DELAY_SEC = 0.25
TTS_TIMEOUT_SEC = 30

SIGNED_VALUE_FLAGS = {"--w-rate", "--ex-rate", "--pitch", "--zh-rate", "--zh-pitch"}


def normalize_rate(val: str) -> str:
    s = str(val).strip().replace(" ", "")
    if not s:
        return "+0%"
    if s.endswith("%"):
        s = s[:-1]
    try:
        n = int(float(s))
    except ValueError:
        raise ValueError(f"語速格式無效：{val!r}（請使用例如 '-10%'、'+0%'、'+5%'）")
    n = max(-90, min(100, n))
    return f"+{n}%" if n >= 0 else f"{n}%"


def normalize_pitch(val: str) -> str:
    s = str(val).strip().replace(" ", "")
    if not s:
        return "+0Hz"
    m = re.fullmatch(r"([+-]?\d+)(Hz|hz|st)?", s)
    if not m:
        raise ValueError(f"音高格式無效：{val!r}（請使用例如 '+0Hz'、'-2Hz'、'+2Hz'）")
    num = int(m.group(1))
    unit = "st" if (m.group(2) and m.group(2).lower() == "st") else "Hz"
    if num == 0:
        return f"+0{unit}"
    return f"+{num}{unit}" if num > 0 else f"{num}{unit}"


def preprocess_argv(argv: list) -> list:
    out = []
    i = 0
    while i < len(argv):
        tok = argv[i]
        if tok in SIGNED_VALUE_FLAGS and i + 1 < len(argv):
            out.append(f"{tok}={argv[i + 1]}")
            i += 2
        else:
            out.append(tok)
            i += 1
    return out


def clean_line(text: str) -> str:
    return str(text if text is not None else "").replace("\r", " ").replace("\n", " ").strip()


def sanitize_tts_text(text: str) -> str:
    t = clean_line(text)
    t = t.replace("；", "，").replace(";", "，").replace(" / ", "，")
    return t


def parse_grammar_english(example_text: str) -> str:
    """擷取文法範例中的英文句子，並移除全形翻譯括號與含中文的補充括號（如 (不加 s)）。"""
    s = str(example_text if example_text is not None else "").strip()
    if not s:
        return ""
    idx = s.find("（")
    if idx > 0:
        s = s[:idx]
    s = re.sub(r"\([^)]*[\u4e00-\u9fff][^)]*\)", "", s)
    s = re.sub(r"\s{2,}", " ", s).strip()
    if not any("a" <= ch.lower() <= "z" for ch in s):
        return ""
    return s


def primary_pos(pos_str: str) -> str:
    cleaned = clean_line(pos_str).lower()
    if not cleaned:
        return ""
    return re.split(r"[/,；;\s]+", cleaned)[0]


def make_vocab_key(word: str, pos_str: str) -> str:
    return f"{clean_line(word).lower()}||{primary_pos(pos_str)}"


def make_vocab_slug(word: str, pos_str: str) -> str:
    w = re.sub(r"[^a-z0-9]+", "_", clean_line(word).lower()).strip("_")
    p = re.sub(r"[^a-z0-9]+", "_", primary_pos(pos_str)).strip("_")
    if not w:
        w = hashlib.sha1(clean_line(word).encode("utf-8")).hexdigest()[:8]
    return f"{w}__{p}" if p else w


def make_grammar_slug(rule_id: str) -> str:
    s = re.sub(r"[^a-z0-9_-]+", "_", clean_line(rule_id).lower()).strip("_")
    if not s:
        s = hashlib.sha1(clean_line(rule_id).encode("utf-8")).hexdigest()[:8]
    return s


def resolve_spoken_word(word: str, pos_str: str) -> tuple:
    if not ENABLE_SPOKEN_OVERRIDES:
        return (word, "")
    key = (clean_line(word).lower(), primary_pos(pos_str))
    override = SPOKEN_WORD_OVERRIDES.get(key)
    if override:
        return (override, override)
    return (word, "")


def cache_key_for(spoken_text: str, voice: str, rate: str, pitch: str = "+0Hz") -> str:
    """與 toeic_commute_edge_tts_v4.py 完全一致的快取鍵值格式。"""
    if pitch == "+0Hz":
        raw_key = f"{voice}|{rate}|{spoken_text}"
    else:
        raw_key = f"{voice}|{rate}|{pitch}|{spoken_text}"
    return hashlib.sha1(raw_key.encode("utf-8")).hexdigest()[:16]


def read_csv_rows(csv_path: Path) -> tuple:
    for enc in ("utf-8-sig", "cp950"):
        try:
            with csv_path.open("r", encoding=enc, newline="") as f:
                reader = csv.DictReader(f)
                headers = [clean_line(h) for h in (reader.fieldnames or [])]
                rows = []
                for r in reader:
                    rows.append({clean_line(k): (v if v is not None else "").strip() for k, v in r.items() if k is not None})
                return (headers, rows, enc)
        except UnicodeDecodeError:
            continue
    raise UnicodeDecodeError("csv", b"", 0, 1, f"無法以 utf-8-sig 或 cp950 讀取：{csv_path}")


def load_prev_manifest() -> dict:
    if not MANIFEST_PATH.exists():
        return {"vocab": {}, "grammar": {}}
    try:
        data = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            data.setdefault("vocab", {})
            data.setdefault("grammar", {})
            return data
    except Exception as e:
        print(f"[提示] 舊版 manifest.json 無法讀取（{e}），將重新建立。")
    return {"vocab": {}, "grammar": {}}


def assign_grammar_ids(rows: list) -> list:
    counters = {}
    out = []
    for r in rows:
        gid = clean_line(r.get("規則ID", ""))
        if not gid:
            unit = clean_line(r.get("來源單元", ""))
            digits = "".join(ch for ch in unit if ch.isdigit())
            prefix = f"G{digits.zfill(2)}" if digits else "GXX"
            counters[prefix] = counters.get(prefix, 0) + 1
            gid = f"{prefix}-{counters[prefix]:02d}"
        out.append((gid, r))
    return out


async def ensure_cached_tts(edge_tts, text: str, voice: str, rate: str, pitch: str) -> tuple:
    """回傳 (快取檔Path或None, full_hash, 是否命中快取)。"""
    spoken = sanitize_tts_text(text)
    if not spoken or not any(ch.isalnum() for ch in spoken):
        return (None, "", False)

    ck = cache_key_for(spoken, voice, rate, pitch)
    cache_path = CACHE_DIR / f"{ck}.mp3"
    if cache_path.exists() and cache_path.stat().st_size > 0:
        return (cache_path, ck, True)

    part_path = cache_path.with_suffix(".mp3.part")
    kwargs = {"rate": rate}
    if pitch != "+0Hz":
        kwargs["pitch"] = pitch

    last_err = None
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            part_path.unlink(missing_ok=True)
            await asyncio.wait_for(
                edge_tts.Communicate(spoken, voice, **kwargs).save(str(part_path)),
                timeout=TTS_TIMEOUT_SEC,
            )
            if part_path.exists() and part_path.stat().st_size > 0:
                part_path.replace(cache_path)
                await asyncio.sleep(REQUEST_DELAY_SEC)
                return (cache_path, ck, False)
            raise RuntimeError("產出的音檔為空白")
        except Exception as e:
            last_err = e
            part_path.unlink(missing_ok=True)
            if attempt < MAX_RETRIES:
                wait_sec = RETRY_BASE_SEC * attempt
                print(f"    [重試 {attempt}/{MAX_RETRIES - 1}] {type(e).__name__}，{wait_sec:.1f}s 後再試：{spoken[:36]}")
                await asyncio.sleep(wait_sec)

    print(f"    [失敗略過] {type(last_err).__name__}: {last_err}｜{spoken[:50]}")
    return (None, ck, False)


def atomic_copy(src: Path, dst: Path):
    tmp = dst.with_suffix(".mp3.tmp")
    tmp.unlink(missing_ok=True)
    tmp.write_bytes(src.read_bytes())
    tmp.replace(dst)


async def list_available_voices():
    import edge_tts
    voices = await edge_tts.list_voices()
    en_us = sorted([v for v in voices if v.get("Locale") == "en-US"], key=lambda v: v.get("ShortName", ""))
    print(f"=== 可用美式英語語音 en-US（共 {len(en_us)} 個）===")
    for v in en_us:
        print(f"  {v.get('ShortName', ''):36s} ({v.get('Gender', '')})")
    print("\n將 ShortName 填入腳本頂部 EN_WORD_VOICE / EN_EXAMPLE_VOICE，或用 --voice / --ex-voice 指定。")


async def run_preview(rate: str, pitch: str):
    import edge_tts
    voices = await edge_tts.list_voices()
    available_us = {v.get("ShortName") for v in voices if v.get("Locale") == "en-US"}
    picked = [v for v in PREVIEW_CANDIDATE_VOICES if v in available_us]
    if not picked:
        picked = sorted(available_us)[:5]
    if not picked:
        print("[錯誤] 無法取得 en-US 語音清單，請檢查網路連線。")
        return

    preview_dir = BASE_DIR / "_voice_previews"
    preview_dir.mkdir(parents=True, exist_ok=True)
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    print(f"將輸出 {len(picked)} 支美式語音獨立試聽檔至 {preview_dir.name}/（語速 {rate}，音高 {pitch}）：")
    for v in picked:
        cp, _, hit = await ensure_cached_tts(edge_tts, PREVIEW_TEXT, v, rate, pitch)
        if cp:
            dst = preview_dir / f"{v}.mp3"
            atomic_copy(cp, dst)
            tag = "快取" if hit else "新抓"
            print(f"  [{tag}] {dst.name}")
    print(f"\n試聽完成！直接打開 {preview_dir.name}/ 資料夾逐一播放比較即可。")


async def sync_clip(
    edge_tts,
    text: str,
    voice: str,
    rate: str,
    pitch: str,
    filename: str,
    prev_hash: str,
    force: bool,
    dry_run: bool,
) -> tuple:
    """回傳 (status, short_hash)，status in ('skip', 'cache', 'synth', 'fail', 'plan', 'empty')。"""
    spoken = sanitize_tts_text(text)
    if not spoken or not any(ch.isalnum() for ch in spoken):
        return ("empty", "")

    full_hash = cache_key_for(spoken, voice, rate, pitch)
    short_hash = full_hash[:8]
    dst = AUDIO_DIR / filename

    if not force and dst.exists() and dst.stat().st_size > 0 and prev_hash == short_hash:
        return ("skip", short_hash)

    cache_path = CACHE_DIR / f"{full_hash}.mp3"
    if dry_run:
        if cache_path.exists() and cache_path.stat().st_size > 0:
            return ("plan_cache", short_hash)
        return ("plan_synth", short_hash)

    cp, _, from_cache = await ensure_cached_tts(edge_tts, spoken, voice, rate, pitch)
    if cp is None:
        return ("fail", prev_hash if (dst.exists() and dst.stat().st_size > 0) else "")

    atomic_copy(cp, dst)
    return ("cache" if from_cache else "synth", short_hash)


def compute_manifest_version(vocab_map: dict, grammar_map: dict) -> str:
    payload = json.dumps({"v": vocab_map, "g": grammar_map}, ensure_ascii=False, sort_keys=True)
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()[:12]


async def run(args):
    pitch = normalize_pitch(args.pitch if args.pitch is not None else EN_PITCH)
    w_rate = normalize_rate(args.w_rate if args.w_rate is not None else EN_WORD_RATE)
    ex_rate = normalize_rate(args.ex_rate if args.ex_rate is not None else EN_EXAMPLE_RATE)
    w_voice = (args.voice or EN_WORD_VOICE).strip()
    ex_voice = (args.ex_voice or EN_EXAMPLE_VOICE or w_voice).strip()
    include_zh = bool(args.with_zh or INCLUDE_ZH_AUDIO)
    zh_voice = (args.zh_voice or ZH_VOICE).strip()
    zh_rate = normalize_rate(args.zh_rate if args.zh_rate is not None else ZH_RATE)
    zh_pitch = normalize_pitch(args.zh_pitch if args.zh_pitch is not None else ZH_PITCH)

    if args.list_voices:
        await list_available_voices()
        return

    if args.preview:
        await run_preview(ex_rate, pitch)
        return

    import edge_tts

    include_vocab = not args.only_grammar
    include_grammar = not args.only_vocab

    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)

    prev = load_prev_manifest()
    is_partial = bool(args.batch or (args.max_words and args.max_words > 0) or args.only_vocab or args.only_grammar)
    vocab_map = dict(prev.get("vocab", {})) if is_partial else {}
    grammar_map = dict(prev.get("grammar", {})) if is_partial else {}

    stats = {"skip": 0, "cache": 0, "synth": 0, "fail": 0, "plan_cache": 0, "plan_synth": 0}
    failed_labels = []
    referenced_files = set()

    if include_vocab:
        if not VOCAB_CSV_PATH.exists():
            print(f"[錯誤] 找不到單字 CSV：{VOCAB_CSV_PATH}")
            return
        headers, rows, enc = read_csv_rows(VOCAB_CSV_PATH)
        for req in ("單字",):
            if req not in headers:
                print(f"[錯誤] 單字 CSV 缺少欄位：{req}（實際欄位：{headers}）")
                return

        target_rows = [r for r in rows if clean_line(r.get("單字", ""))]
        if args.batch:
            batch_set = {b.strip() for b in args.batch}
            target_rows = [r for r in target_rows if clean_line(r.get("來源批次", "")) in batch_set]
        if args.max_words and args.max_words > 0:
            target_rows = target_rows[:args.max_words]

        print(f"單字來源：{VOCAB_CSV_PATH.name}（{enc}），本次處理 {len(target_rows)} 筆")
        zh_note = f"｜中文={zh_voice} ({zh_rate})" if include_zh else "｜中文=略過（可加 --with-zh）"
        print(f"語音設定：單字={w_voice} ({w_rate})｜例句={ex_voice} ({ex_rate})｜音高={pitch}{zh_note}")

        used_slugs = set()
        for idx, r in enumerate(target_rows, start=1):
            word = clean_line(r.get("單字", ""))
            pos = clean_line(r.get("詞性", ""))
            ex = clean_line(r.get("例句", ""))
            zh = clean_line(r.get("中文解釋", ""))
            exzh = clean_line(r.get("例句翻譯", ""))
            key = make_vocab_key(word, pos)
            slug = make_vocab_slug(word, pos)
            if slug in used_slugs:
                slug = f"{slug}_{hashlib.sha1(key.encode('utf-8')).hexdigest()[:4]}"
            used_slugs.add(slug)

            spoken_w, cue = resolve_spoken_word(word, pos)
            prev_entry = prev.get("vocab", {}).get(key, {})
            new_entry = {}
            if cue:
                new_entry["cue"] = cue

            w_fname = f"w_{slug}.mp3"
            w_st, w_h = await sync_clip(
                edge_tts, spoken_w, w_voice, w_rate, pitch,
                w_fname, prev_entry.get("wh", "") if prev_entry.get("w") == w_fname else "",
                args.force, args.dry_run,
            )
            stats[w_st] = stats.get(w_st, 0) + 1
            if w_h:
                new_entry["w"] = w_fname
                new_entry["wh"] = w_h
                referenced_files.add(w_fname)
            elif w_st == "fail":
                failed_labels.append(f"{word}({pos})[單字]")

            if ex:
                ex_fname = f"ex_{slug}.mp3"
                ex_st, ex_h = await sync_clip(
                    edge_tts, ex, ex_voice, ex_rate, pitch,
                    ex_fname, prev_entry.get("eh", "") if prev_entry.get("ex") == ex_fname else "",
                    args.force, args.dry_run,
                )
                stats[ex_st] = stats.get(ex_st, 0) + 1
                if ex_h:
                    new_entry["ex"] = ex_fname
                    new_entry["eh"] = ex_h
                    referenced_files.add(ex_fname)
                elif ex_st == "fail":
                    failed_labels.append(f"{word}({pos})[例句]")

            if include_zh:
                if zh:
                    zh_fname = f"zh_{slug}.mp3"
                    zh_st, zh_h = await sync_clip(
                        edge_tts, zh, zh_voice, zh_rate, zh_pitch,
                        zh_fname, prev_entry.get("zhh", "") if prev_entry.get("zh") == zh_fname else "",
                        args.force, args.dry_run,
                    )
                    stats[zh_st] = stats.get(zh_st, 0) + 1
                    if zh_h:
                        new_entry["zh"] = zh_fname
                        new_entry["zhh"] = zh_h
                        referenced_files.add(zh_fname)
                    elif zh_st == "fail":
                        failed_labels.append(f"{word}({pos})[中文]")
                if exzh:
                    ez_fname = f"ez_{slug}.mp3"
                    ez_st, ez_h = await sync_clip(
                        edge_tts, exzh, zh_voice, zh_rate, zh_pitch,
                        ez_fname, prev_entry.get("ezh", "") if prev_entry.get("ez") == ez_fname else "",
                        args.force, args.dry_run,
                    )
                    stats[ez_st] = stats.get(ez_st, 0) + 1
                    if ez_h:
                        new_entry["ez"] = ez_fname
                        new_entry["ezh"] = ez_h
                        referenced_files.add(ez_fname)
                    elif ez_st == "fail":
                        failed_labels.append(f"{word}({pos})[翻譯]")
            else:
                # 未開啟 --with-zh 時，若舊 manifest 已有中文音檔且檔案存在，保留不覆蓋
                for fk, hk in (("zh", "zhh"), ("ez", "ezh")):
                    old_f = prev_entry.get(fk, "")
                    if old_f and (AUDIO_DIR / old_f).exists() and (AUDIO_DIR / old_f).stat().st_size > 0:
                        new_entry[fk] = old_f
                        new_entry[hk] = prev_entry.get(hk, "")
                        referenced_files.add(old_f)

            if new_entry.get("w") or new_entry.get("ex") or new_entry.get("zh") or new_entry.get("ez"):
                vocab_map[key] = new_entry

            if idx % 25 == 0 or idx == len(target_rows) or w_st == "synth":
                note = f"（{cue}）" if cue else ""
                print(f"  [單字 {idx}/{len(target_rows)}] {word}{note} -> w:{w_st}" + (f" / ex:{ex_st}" if ex else ""))

    if include_grammar:
        if GRAMMAR_CSV_PATH.exists():
            g_headers, g_rows, g_enc = read_csv_rows(GRAMMAR_CSV_PATH)
            g_items = assign_grammar_ids(g_rows)
            print(f"\n文法來源：{GRAMMAR_CSV_PATH.name}（{g_enc}），本次處理 {len(g_items)} 條")
            for idx, (gid, r) in enumerate(g_items, start=1):
                en_ex = parse_grammar_english(r.get("多益範例與解析", ""))
                if not en_ex:
                    continue
                g_slug = make_grammar_slug(gid)
                g_fname = f"g_{g_slug}.mp3"
                prev_g = prev.get("grammar", {}).get(gid, {})
                g_st, g_h = await sync_clip(
                    edge_tts, en_ex, ex_voice, ex_rate, pitch,
                    g_fname, prev_g.get("eh", "") if prev_g.get("ex") == g_fname else "",
                    args.force, args.dry_run,
                )
                stats[g_st] = stats.get(g_st, 0) + 1
                if g_h:
                    grammar_map[gid] = {"ex": g_fname, "eh": g_h}
                    referenced_files.add(g_fname)
                elif g_st == "fail":
                    failed_labels.append(f"{gid}[文法例句]")
                if idx % 15 == 0 or idx == len(g_items) or g_st == "synth":
                    print(f"  [文法 {idx}/{len(g_items)}] {gid} -> {g_st}")
        elif args.only_grammar:
            print(f"[錯誤] 找不到文法 CSV：{GRAMMAR_CSV_PATH}")
            return
        else:
            print(f"\n[提示] 未找到 {GRAMMAR_CSV_PATH.name}，本次略過文法例句（僅產出單字音檔）。")

    if args.dry_run:
        print(
            f"\n[預檢結果 dry-run] 預計略過（未變動）{stats['skip']} 支｜"
            f"直接從 _tts_cache 複製 {stats['plan_cache']} 支｜"
            f"需要連線合成 {stats['plan_synth']} 支"
        )
        return

    # 計算總檔案大小與是否清理孤兒 MP3
    if args.clean and not is_partial:
        removed = 0
        for f in AUDIO_DIR.glob("*.mp3"):
            if f.name not in referenced_files:
                f.unlink(missing_ok=True)
                removed += 1
        if removed:
            print(f"已清理 {removed} 支不再出現於 CSV 的舊 MP3 檔。")

    manifest = {
        "version": compute_manifest_version(vocab_map, grammar_map),
        "voice": w_voice,
        "exVoice": ex_voice,
        "wRate": w_rate,
        "exRate": ex_rate,
        "pitch": pitch,
        "updatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "zhVoice": zh_voice if include_zh else prev.get("zhVoice", ""),
        "zhRate": zh_rate if include_zh else prev.get("zhRate", ""),
        "counts": {
            "vocabWord": sum(1 for v in vocab_map.values() if v.get("w")),
            "vocabExample": sum(1 for v in vocab_map.values() if v.get("ex")),
            "vocabZh": sum(1 for v in vocab_map.values() if v.get("zh")),
            "vocabExZh": sum(1 for v in vocab_map.values() if v.get("ez")),
            "grammarExample": sum(1 for g in grammar_map.values() if g.get("ex")),
        },
        "vocab": dict(sorted(vocab_map.items())),
        "grammar": dict(sorted(grammar_map.items())),
    }
    tmp_m = MANIFEST_PATH.with_suffix(".json.tmp")
    tmp_m.write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    tmp_m.replace(MANIFEST_PATH)

    mp3_files = list(AUDIO_DIR.glob("*.mp3"))
    total_mb = sum(f.stat().st_size for f in mp3_files) / (1024 * 1024)
    print(
        f"\n完成！已寫出 {AUDIO_DIR.name}/（共 {len(mp3_files)} 支 MP3，約 {total_mb:.1f} MB）"
        f" 與 {AUDIO_DIR.name}/{MANIFEST_PATH.name}（版本 {manifest['version']}）"
    )
    print(
        f"統計：未變動略過 {stats['skip']} 支｜快取秒拷 {stats['cache']} 支｜"
        f"新合成 {stats['synth']} 支｜失敗 {stats['fail']} 支"
    )
    if failed_labels:
        print(f"[提醒] 以下片段失敗（重跑一次會自動補齊）：{failed_labels[:15]}" + ("..." if len(failed_labels) > 15 else ""))
    print(
        "\n下一步：將整個 audio/ 資料夾連同新版 index.html、sw.js 一起上傳／推送到 Cloudflare Pages 或 GitHub Pages 即可！"
        "（Google Sheets 與 Apps Script 不需要更動。）"
    )


def parse_args():
    p = argparse.ArgumentParser(description="多益 PWA 獨立小 MP3 音檔產生器（純 edge-tts，免 pandas/ffmpeg）")
    p.add_argument("--list-voices", action="store_true", help="列出目前 edge-tts 支援的美式英語語音")
    p.add_argument("--preview", action="store_true", help="輸出各款美式語音的獨立試聽 MP3 至 _voice_previews/")
    p.add_argument("--voice", help="覆蓋 EN_WORD_VOICE")
    p.add_argument("--ex-voice", help="覆蓋 EN_EXAMPLE_VOICE（可設不同男女聲）")
    p.add_argument("--w-rate", help="覆蓋 EN_WORD_RATE，例如 -10%%")
    p.add_argument("--ex-rate", help="覆蓋 EN_EXAMPLE_RATE，例如 -5%%")
    p.add_argument("--pitch", help="覆蓋 EN_PITCH，例如 +0Hz")
    p.add_argument("--batch", nargs="+", help="只轉指定來源批次，例如 10-多音字拆列（會保留既有 manifest 條目）")
    p.add_argument("--only-vocab", action="store_true", help="只產生單字與單字例句 MP3")
    p.add_argument("--only-grammar", action="store_true", help="只產生文法英文例句 MP3")
    p.add_argument("--max-words", type=int, help="限制處理單字筆數（測試用）")
    p.add_argument("--force", action="store_true", help="忽略雜湊檢查，強制重抓並覆蓋 audio/*.mp3")
    p.add_argument("--clean", action="store_true", help="全量執行時刪除不再出現於 CSV 的舊 MP3")
    p.add_argument("--with-zh", action="store_true", help="一併產出中文解釋（zh_*.mp3）與例句翻譯（ez_*.mp3）供全流程自動連播")
    p.add_argument("--zh-voice", help="覆蓋 ZH_VOICE，預設 zh-TW-HsiaoChenNeural")
    p.add_argument("--zh-rate", help="覆蓋 ZH_RATE，例如 +5%%")
    p.add_argument("--zh-pitch", help="覆蓋 ZH_PITCH，例如 +0Hz")
    p.add_argument("--dry-run", action="store_true", help="預檢需複製或新合成的檔案數，不實際連線")
    return p.parse_args(preprocess_argv(sys.argv[1:]))


if __name__ == "__main__":
    try:
        asyncio.run(run(parse_args()))
    except ModuleNotFoundError as e:
        print(f"\n[缺少套件] {e}")
        print("請在終端機執行：python -m pip install edge-tts")
    except Exception:
        print("\n[執行時發生錯誤]")
        traceback.print_exc()
    finally:
        if sys.stdin and sys.stdin.isatty():
            input("\n請按 Enter 鍵關閉視窗...")
