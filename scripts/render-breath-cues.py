"""Render the Breathe player's spoken cues to MP3 with Kokoro (open-source TTS, Apache-2.0).

Same setup as render-affirmations.py. The cue list must match BREATH_CUES in
src/app.jsx: each id becomes audio/breath/<folder>/<id>.mp3.

    .venv/bin/python scripts/render-breath-cues.py --model-dir <dir> am_michael:michael af_nicole:nicole
"""
import argparse
import os
import subprocess
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

CUES = {
    "in": "Breathe in.",
    "top": "Sip in.",
    "hold": "Hold.",
    "out": "Breathe out.",
    "done": "Well done. Session complete.",
}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("--speed", type=float, default=0.85)
    ap.add_argument("voices", nargs="+", help="<kokoro voice>:<folder>")
    args = ap.parse_args()

    import soundfile as sf
    from kokoro_onnx import Kokoro

    k = Kokoro(os.path.join(args.model_dir, "kokoro-v1.0.int8.onnx"),
               os.path.join(args.model_dir, "voices-v1.0.bin"))
    for spec in args.voices:
        voice, folder = spec.split(":")
        out = os.path.join(ROOT, "audio", "breath", folder)
        os.makedirs(out, exist_ok=True)
        lang = "en-gb" if voice.startswith("b") else "en-us"
        for cue, text in CUES.items():
            samples, sr = k.create(text, voice=voice, speed=args.speed, lang=lang)
            with tempfile.NamedTemporaryFile(suffix=".wav") as wav:
                sf.write(wav.name, samples, sr)
                subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-i", wav.name,
                                "-ac", "1", "-b:a", "64k", os.path.join(out, f"{cue}.mp3")], check=True)
            print(f"  {folder}/{cue}.mp3  {len(samples) / sr:.1f}s")


if __name__ == "__main__":
    main()
