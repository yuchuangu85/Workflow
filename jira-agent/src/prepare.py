#!/usr/bin/env python3
"""Bounded ZIP/TAR/GZIP extraction. Archives remain immutable."""
import gzip
import json
from pathlib import Path, PurePosixPath
import stat
import sys
import tarfile
import zipfile


def prepare(request):
    out = Path(request["outputDir"]).resolve(strict=True)
    max_file = request["limits"]["maxFileBytes"]
    max_total = request["limits"]["maxTotalBytes"]
    files, total, entries = [], 0, 0

    def publish(stream, name, parent):
        nonlocal total, entries
        entries += 1
        if entries > 10000:
            raise ValueError("archive entry limit exceeded")
        parts = PurePosixPath(name.replace("\\", "/"))
        if parts.is_absolute() or ".." in parts.parts or any(":" in p for p in parts.parts):
            raise ValueError("archive traversal")
        destination = out / str(len(files)) / parts
        destination.parent.mkdir(parents=True, exist_ok=True)
        count = 0
        with destination.open("xb") as target:
            while chunk := stream.read(65536):
                count += len(chunk)
                total += len(chunk)
                if count > max_file or total > max_total:
                    raise ValueError("archive byte limit exceeded")
                target.write(chunk)
        if count:
            suffix = destination.suffix.lower()
            if suffix in (".zip", ".tar", ".gz", ".tgz", ".7z"):
                raise ValueError("nested archives require explicit preprocessing")
            # Only strict UTF-8 text is handed to a text-only stage.
            with destination.open("r", encoding="utf-8") as text:
                for line in text:
                    if "\x00" in line:
                        raise ValueError("binary archive member")
            files.append({"path": str(destination), "kind": "log", "originalPath": parent})

    for artifact in request["artifacts"]:
        source = Path(artifact["path"])
        if artifact["kind"] != "log":
            continue
        suffix = source.suffix.lower()
        if suffix == ".zip":
            with zipfile.ZipFile(source) as archive:
                for entry in archive.infolist():
                    mode = entry.external_attr >> 16
                    if stat.S_ISLNK(mode) or (stat.S_IFMT(mode) not in (0, stat.S_IFREG, stat.S_IFDIR)) or entry.flag_bits & 1:
                        raise ValueError("symlink/encrypted ZIP entry")
                    if entry.is_dir():
                        continue
                    if entry.file_size > max_file:
                        raise ValueError("archive member too large")
                    with archive.open(entry) as stream:
                        publish(stream, entry.filename, str(source))
        elif suffix in (".tar", ".tgz") or source.name.lower().endswith(".tar.gz"):
            with tarfile.open(source, "r:*") as archive:
                for entry in archive:
                    if entry.isdir():
                        continue
                    if not entry.isfile() or entry.size > max_file:
                        raise ValueError("unsafe TAR entry")
                    with archive.extractfile(entry) as stream:
                        publish(stream, entry.name, str(source))
        elif suffix == ".gz":
            with gzip.open(source, "rb") as stream:
                publish(stream, source.stem + ".txt", str(source))
        elif suffix == ".7z":
            raise ValueError("7z preprocessing is not configured; provide an explicit trusted adapter")
    return {"files": files}


if __name__ == "__main__":
    try:
        print(json.dumps(prepare(json.load(sys.stdin))))
    except Exception as error:
        print("Archive preprocessing failed: " + type(error).__name__, file=sys.stderr)
        sys.exit(1)
