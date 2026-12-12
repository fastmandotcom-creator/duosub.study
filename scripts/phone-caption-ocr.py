#!/usr/bin/env python3
"""Read captions displayed on a USB-connected Android phone.

The phone only renders; this Mac does the recognition with Apple's Vision OCR
(accurate, on-device, no phone app required). Works for any app whose captions
are visible on screen: Android Live Caption, meeting apps, video players.

Usage:
    scripts/phone-caption-ocr.py                # live loop, prints new caption lines
    scripts/phone-caption-ocr.py --once --all   # one frame, every recognised line + boxes
    scripts/phone-caption-ocr.py --bottom 0.35  # restrict to the bottom 35% of the screen

Requires: adb (android-platform-tools), pyobjc (Quartz, Vision) on macOS.
"""
from __future__ import annotations

import argparse
import subprocess
import sys
import time

import Quartz  # noqa: F401  (loads the CoreGraphics bridge)
import Vision
from Foundation import NSData


def screencap() -> bytes:
    return subprocess.run(
        ["adb", "exec-out", "screencap", "-p"],
        capture_output=True,
        check=True,
    ).stdout


def ocr(png: bytes, min_conf: float, languages: list[str]) -> list[tuple[str, float, float, float]]:
    """Return (text, confidence, y, x) with normalized origin at bottom-left."""
    data = NSData.dataWithBytes_length_(png, len(png))
    handler = Vision.VNImageRequestHandler.alloc().initWithData_options_(data, None)
    request = Vision.VNRecognizeTextRequest.alloc().init()
    request.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
    request.setUsesLanguageCorrection_(True)
    request.setRecognitionLanguages_(languages)
    ok, error = handler.performRequests_error_([request], None)
    if not ok:
        raise RuntimeError(f"Vision OCR failed: {error}")
    rows = []
    for observation in request.results() or []:
        candidate = observation.topCandidates_(1)[0]
        confidence = float(candidate.confidence())
        if confidence < min_conf:
            continue
        box = observation.boundingBox()
        rows.append((candidate.string(), confidence, float(box.origin.y), float(box.origin.x)))
    return rows


def caption_text(rows: list[tuple[str, float, float, float]], bottom: float) -> str:
    kept = [r for r in rows if r[2] <= bottom]
    kept.sort(key=lambda r: (-r[2], r[3]))  # top to bottom, then left to right
    return " ".join(r[0] for r in kept).strip()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--once", action="store_true", help="read a single frame and exit")
    parser.add_argument("--interval", type=float, default=0.8, help="seconds between frames (default 0.8)")
    parser.add_argument("--bottom", type=float, default=0.45, help="keep text in the bottom fraction of the screen")
    parser.add_argument("--min-conf", type=float, default=0.3, help="minimum OCR confidence")
    parser.add_argument("--lang", action="append", default=None, help="OCR language, repeatable (default en-US)")
    parser.add_argument("--all", action="store_true", help="ignore --bottom and print every line with its box")
    args = parser.parse_args()

    languages = args.lang or ["en-US"]
    recent: list[str] = []
    try:
        while True:
            rows = ocr(screencap(), args.min_conf, languages)
            if args.all:
                for text, conf, y, x in sorted(rows, key=lambda r: (-r[2], r[3])):
                    print(f"y={y:.2f} x={x:.2f} conf={conf:.2f}  {text}")
            else:
                text = caption_text(rows, args.bottom)
                if text and text not in recent:
                    print(text, flush=True)
                    recent = (recent + [text])[-8:]
            if args.once:
                return 0
            time.sleep(args.interval)
    except KeyboardInterrupt:
        return 0
    except subprocess.CalledProcessError as exc:
        print(f"adb failed: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
