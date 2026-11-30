#!/usr/bin/env python3
"""
Local CPU LLM metadata & backdrop-query extractor using llama.cpp + Qwen2.5-1.5B-Instruct (Q4_K_M).
Caches the GGUF model once in /data/models/ and runs per-track on CPU (0 MB idle RAM, 0 VRAM).
"""
import argparse
import json
import os
import re
import subprocess
import sys
import urllib.request
from pathlib import Path

MODEL_URL = "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf"
MODEL_FILENAME = "qwen2.5-1.5b-instruct-q4_k_m.gguf"


def ensure_model(models_dir: Path) -> Path:
    models_dir.mkdir(parents=True, exist_ok=True)
    dst = models_dir / MODEL_FILENAME
    if dst.exists() and dst.stat().st_size > 500_000_000:
        return dst
    tmp = models_dir / (MODEL_FILENAME + ".part")
    req = urllib.request.Request(MODEL_URL, headers={"User-Agent": "playlist.cubus.sh/1.0"})
    with urllib.request.urlopen(req, timeout=300) as r, open(tmp, "wb") as f:
        while True:
            chunk = r.read(1 << 20)
            if not chunk:
                break
            f.write(chunk)
    os.replace(tmp, dst)
    return dst


def extract_json_object(text: str):
    # Find the outermost JSON object in LLM output
    m = re.search(r"\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}", text, re.DOTALL)
    if not m:
        return None
    try:
        return json.loads(m.group(0))
    except Exception:
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--raw-title", required=True)
    ap.add_argument("--channel", default="")
    ap.add_argument("--uploader", default="")
    ap.add_argument("--yt-track", default="")
    ap.add_argument("--yt-artist", default="")
    ap.add_argument("--data-dir", default=os.environ.get("DATA_DIR", "/data"))
    args = ap.parse_args()

    llama_dir = Path(os.environ.get("LLAMA_DIR", "/opt/llama"))
    llama_bin = llama_dir / "llama-cli"
    if not llama_bin.exists():
        raise SystemExit(f"llama-cli not found at {llama_bin}")

    model_path = ensure_model(Path(args.data_dir) / "models")

    sys_msg = (
        "You extract clean music metadata from YouTube video info. "
        "Remove MV, M/V, Official Video, Official Audio, Lyrics, brackets, and label names. "
        "Preserve the artist's natural name (keep Korean/Japanese/English as appropriate, e.g. '권은비' or 'Ed Sheeran') "
        "and the clean song title only. Also output 2 short English landscape photography/2D-art search queries "
        "(3-4 words each) that match the song's vibe (NO text, NO album cover, NO microphones). "
        'Output ONLY valid JSON: {"title":"...","artist":"...","backdrop_queries":["...","..."]}'
    )
    user_msg = (
        f"YouTube Title: {args.raw_title}\n"
        f"Channel: {args.channel}\n"
        f"Uploader: {args.uploader}\n"
        f"Metadata Track: {args.yt_track}\n"
        f"Metadata Artist: {args.yt_artist}\n"
        "Return JSON only."
    )

    prompt = (
        f"<|im_start|>system\n{sys_msg}<|im_end|>\n"
        f"<|im_start|>user\n{user_msg}<|im_end|>\n"
        f"<|im_start|>assistant\n"
    )

    env = dict(os.environ)
    env["LD_LIBRARY_PATH"] = str(llama_dir) + (":" + env["LD_LIBRARY_PATH"] if env.get("LD_LIBRARY_PATH") else "")

    proc = subprocess.run(
        [
            str(llama_bin),
            "-m", str(model_path),
            "-p", prompt,
            "-n", "120",
            "--temp", "0.1",
            "-t", "4",
            "-ngl", "0",
            "--no-display-prompt",
            "--single-turn",
            "--log-disable",
        ],
        capture_output=True,
        text=True,
        timeout=90,
        env=env,
    )
    if proc.returncode != 0:
        sys.stderr.write(proc.stderr[-500:] if proc.stderr else "llama-cli failed\n")
        raise SystemExit(proc.returncode)

    parsed = extract_json_object(proc.stdout)
    if not parsed or not isinstance(parsed.get("title"), str) or not parsed["title"].strip():
        sys.stderr.write(f"unparseable LLM output: {proc.stdout[:300]}\n")
        raise SystemExit(1)

    queries = parsed.get("backdrop_queries")
    if not isinstance(queries, list):
        queries = []
    queries = [str(q).strip() for q in queries if isinstance(q, str) and q.strip()][:3]

    print(json.dumps({
        "title": parsed["title"].strip(),
        "artist": str(parsed.get("artist") or "").strip(),
        "backdrop_queries": queries,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
