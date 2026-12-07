"""Render the Motivation affirmations to MP3 with Kokoro (open-source TTS, Apache-2.0).

The list is read straight out of src/app.jsx (AFFIRMATION_SECTIONS), so the clips and
the app can't drift apart: each clip is named by affirmSlug() of its text, the
same function the app uses to find it. Edit an affirmation, re-run this, and
the new clip has a new name; delete the stale ones it reports.

    python3 -m venv .venv && .venv/bin/pip install kokoro-onnx soundfile
    # model files, from https://github.com/thewh1teagle/kokoro-onnx/releases (model-files-v1.0):
    #   kokoro-v1.0.int8.onnx, voices-v1.0.bin
    .venv/bin/python scripts/render-affirmations.py --model-dir <dir> am_michael:michael [af_nicole:nicole ...]

Each argument is <kokoro voice>:<folder>; clips go to audio/affirmations/<folder>/.
Needs ffmpeg on the PATH (WAV -> mono 64 kbps MP3).
"""
import argparse
import os
import re
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def affirm_slug(text: str) -> str:
    # Must match affirmSlug() in src/app.jsx.
    return re.sub(r"^-|-$", "", re.sub(r"[^a-z0-9]+", "-", text.lower()))[:60]


def read_affirmations() -> list[str]:
    src = open(os.path.join(ROOT, "src", "app.jsx"), encoding="utf-8").read()
    body = re.search(r"const AFFIRMATION_SECTIONS = \[(.*?)\n\];", src, re.S).group(1)
    # Plain single-quoted strings, one per line, no escapes (the app's list is written that way).
    return re.findall(r"^\s+'([^'\\]*)',\s*$", body, re.M)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("--speed", type=float, default=0.9)
    ap.add_argument("voices", nargs="+", help="<kokoro voice>:<folder>, e.g. am_michael:michael")
    args = ap.parse_args()

    import soundfile as sf
    from kokoro_onnx import Kokoro

    texts = read_affirmations()
    slugs = [affirm_slug(t) for t in texts]
    if len(set(slugs)) != len(slugs):
        sys.exit("two affirmations share a slug; reword one")
    print(f"{len(texts)} affirmations")

    k = Kokoro(os.path.join(args.model_dir, "kokoro-v1.0.int8.onnx"),
               os.path.join(args.model_dir, "voices-v1.0.bin"))
    for spec in args.voices:
        voice, folder = spec.split(":")
        out = os.path.join(ROOT, "audio", "affirmations", folder)
        os.makedirs(out, exist_ok=True)
        lang = "en-gb" if voice.startswith("b") else "en-us"
        for text, slug in zip(texts, slugs):
            mp3 = os.path.join(out, f"{slug}.mp3")
            if os.path.exists(mp3):
                continue
            samples, sr = k.create(text, voice=voice, speed=args.speed, lang=lang)
            with tempfile.NamedTemporaryFile(suffix=".wav") as wav:
                sf.write(wav.name, samples, sr)
                subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", wav.name,
                                "-ac", "1", "-b:a", "64k", mp3], check=True)
            print(f"  {folder}/{slug}.mp3")
        stale = sorted(set(f[:-4] for f in os.listdir(out) if f.endswith(".mp3")) - set(slugs))
        for s in stale:
            print(f"  stale (no longer in the list): {folder}/{s}.mp3")


if __name__ == "__main__":
    main()
