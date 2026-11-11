#!/usr/bin/env python3
"""Copy a mapping bound to independently supplied build metadata."""
import hashlib
import json
import os
from pathlib import Path
import ssl
import sys
import urllib.request
from urllib.parse import urlparse
import zipfile
import io

FIELDS = ("packageName", "versionName", "versionCode", "buildId")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("Mapping redirects are not allowed")


def mapping(request):
    build = request["build"]
    if not all(build.get(field) for field in FIELDS):
        raise ValueError("Mapping requires complete build identity")
    manifest = Path(request["proguard"]["manifest"]).resolve(strict=True)
    entries = json.loads(manifest.read_text(encoding="utf-8"))["builds"]
    matches = [entry for entry in entries if all(entry.get(field) == build[field] for field in FIELDS)]
    if len(matches) != 1:
        raise ValueError("No unique exact-build mapping manifest entry")
    entry = matches[0]
    provenance = entry.get("provenance", "").strip()
    if not provenance or len(entry.get("sha256", "")) != 64:
        raise ValueError("Mapping manifest needs build provenance and SHA-256")
    limit = request["limits"]["maxFileBytes"]
    if "url" in entry:
        url = urlparse(entry["url"])
        allowed = request["proguard"].get("allowedHosts", [])
        if url.scheme != "https" or url.hostname not in allowed or url.username or url.password or url.query or url.fragment:
            raise ValueError("Mapping URL is not an allowed HTTPS origin")
        headers = {}
        # Mapping credentials are explicitly separate from the Jira origin.
        token = os.environ.get("MAPPING_TOKEN")
        if token:
            headers["Authorization"] = "Bearer " + token
        opener = urllib.request.build_opener(NoRedirect(), urllib.request.HTTPSHandler(context=ssl.create_default_context()))
        with opener.open(urllib.request.Request(entry["url"], headers=headers), timeout=60) as response:
            data = response.read(limit + 1)
    else:
        source = (manifest.parent / entry["path"]).resolve(strict=True)
        if source.is_symlink() or source.stat().st_size > limit:
            raise ValueError("Mapping file is unsafe or too large")
        data = source.read_bytes()
    if len(data) > limit or hashlib.sha256(data).hexdigest() != entry["sha256"]:
        raise ValueError("Mapping size or hash mismatch")
    if zipfile.is_zipfile(io.BytesIO(data)):
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            members = [item for item in archive.infolist() if Path(item.filename).name == "mapping.txt"]
            if len(members) != 1 or members[0].file_size > limit or members[0].flag_bits & 1:
                raise ValueError("Ambiguous or oversized mapping archive")
            with archive.open(members[0]) as stream:
                data = stream.read(limit + 1)
            if len(data) > limit:
                raise ValueError("Expanded mapping too large")
    destination = Path(request["outputDir"]) / "mapping.txt"
    with destination.open("xb") as target:
        target.write(data)
    return {"identity": {field: entry[field] for field in FIELDS}, "mappingPath": str(destination), "provenance": provenance}


if __name__ == "__main__":
    try:
        print(json.dumps(mapping(json.load(sys.stdin))))
    except Exception as error:
        print("Mapping acquisition blocked: " + type(error).__name__, file=sys.stderr)
        sys.exit(1)
