#!/usr/bin/env python3
"""JSON adapter for exact-build ProGuard retracing with per-line provenance."""
import contextlib
import json
from pathlib import Path
import sys
from deobfuscate import R8Retracer, extract_candidate_classes


def decode(request):
    build = request["build"]
    mapping_file = Path(request["mapping"]["mappingPath"]).resolve(strict=True)
    out = Path(request["outputDir"]).resolve(strict=True)
    logs = []
    for index, raw in enumerate(build["logPaths"]):
        source = Path(raw).resolve(strict=True)
        text = source.read_text(encoding="utf-8")
        retracer = R8Retracer()
        with contextlib.redirect_stdout(sys.stderr):
            retracer.load(str(mapping_file), interest=extract_candidate_classes(text) or None)
        result, line_map = [], []
        for number, line in enumerate(text.splitlines(), 1):
            restored = retracer.retrace_text(line).splitlines() or [""]
            start = len(result) + 1
            result.extend(restored)
            line_map.append({"decodedStart": start, "decodedEnd": len(result), "originalStart": number, "originalEnd": number})
        if not result:
            raise ValueError("Empty source log")
        destination = out / f"{index}-decoded.log"
        with destination.open("x", encoding="utf-8", newline="\n") as target:
            target.write("\n".join(result) + "\n")
        logs.append({"path": str(destination), "originalPath": str(source), "method": "retrace", "lineMap": line_map})
    return {"logs": logs}


if __name__ == "__main__":
    try:
        with contextlib.redirect_stdout(sys.stderr):
            result = decode(json.load(sys.stdin))
        print(json.dumps(result))
    except Exception as error:
        print("ProGuard decode failed: " + type(error).__name__, file=sys.stderr)
        sys.exit(1)
