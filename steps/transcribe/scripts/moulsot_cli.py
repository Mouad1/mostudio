#!/usr/bin/env python3
"""Local Darija ASR worker powered by atlasia/moulsot.v0.3 (Qwen3-ASR-1.7B) + Qwen3-ForcedAligner-0.6B."""
import argparse
import json
import os
import sys
import wave
from pathlib import Path


def wav_duration(path: str) -> float:
    try:
        with wave.open(path, "rb") as w:
            return round(w.getnframes() / float(w.getframerate() or 16000), 3)
    except Exception:
        return 0.0


def map_language(lang: str | None) -> str | None:
    if not lang or lang == "auto":
        return None
    m = {
        "ar": "Arabic",
        "ary": "Arabic",
        "fr": "French",
        "en": "English",
        "es": "Spanish",
        "de": "German",
    }
    return m.get(lang.lower(), lang)


def extract_words(res, duration: float) -> list[dict]:
    words = []
    ts = getattr(res, "time_stamps", None)
    items = getattr(ts, "items", ts) if ts is not None else None
    if items:
        for it in items:
            w = str(getattr(it, "text", None) or (it.get("text") if isinstance(it, dict) else "") or "").strip()
            s = getattr(it, "start_time", None) if not isinstance(it, dict) else it.get("start_time")
            e = getattr(it, "end_time", None) if not isinstance(it, dict) else it.get("end_time")
            if w and isinstance(s, (int, float)) and isinstance(e, (int, float)):
                words.append({"w": w, "start": round(float(s), 3), "end": round(max(float(s), float(e)), 3)})
    if words:
        return words
    # Fallback proportional timing if aligner was disabled or returned empty
    text = str(getattr(res, "text", "") or "").strip()
    tokens = [t for t in text.split() if t]
    if not tokens:
        return []
    span = max(duration, 0.1 * len(tokens))
    total_chars = sum(len(t) for t in tokens) or 1
    at = 0.0
    for idx, tok in enumerate(tokens):
        step = span * (len(tok) / total_chars)
        end = span if idx == len(tokens) - 1 else min(span, at + step)
        words.append({"w": tok, "start": round(at, 3), "end": round(max(at, end), 3)})
        at = end
    return words


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--audio", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--model", default=os.environ.get("MOULSOT_MODEL", "atlasia/moulsot.v0.3"))
    ap.add_argument("--aligner", default=os.environ.get("MOULSOT_ALIGNER", "Qwen/Qwen3-ForcedAligner-0.6B"))
    ap.add_argument("--language", default="Arabic")
    ap.add_argument("--context", default="")
    args = ap.parse_args()

    import torch
    from qwen_asr import Qwen3ASRModel

    device = "cuda" if torch.cuda.is_available() else "cpu"
    dtype = torch.bfloat16
    use_aligner = bool(args.aligner and args.aligner.lower() != "none")
    kwargs = {"dtype": dtype, "device_map": device}
    if use_aligner:
        kwargs["forced_aligner"] = args.aligner
        kwargs["forced_aligner_kwargs"] = {"dtype": dtype, "device_map": device}

    model = Qwen3ASRModel.from_pretrained(args.model, **kwargs)
    lang = map_language(args.language)
    results = model.transcribe(
        audio=args.audio,
        context=args.context or "",
        language=lang,
        return_time_stamps=use_aligner,
    )
    res = results[0] if results else None
    dur = wav_duration(args.audio)
    words = extract_words(res, dur) if res is not None else []
    payload = {
        "language": str(getattr(res, "language", None) or lang or "ar"),
        "text": str(getattr(res, "text", "") or "").strip(),
        "words": words,
    }
    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
