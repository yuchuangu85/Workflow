"""Project pinned llm-anr observations onto verified workflow evidence coordinates."""

import argparse
from collections import Counter, defaultdict
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import sys


PROTOCOL = "workflow.llm-anr.v1"
MAX_BYTES = 512 * 1024
MAX_REQUEST_BYTES = 6 * MAX_BYTES + 16 * 1024  # JSON escaping plus request metadata.
MAX_FILES = 32
MAX_INCIDENTS = 8
MAX_EVENTS = 24
MAX_RECORD_CHARS = 8192
ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
TICKET = re.compile(r"[A-Z][A-Z0-9_]*-[1-9][0-9]*")
DIGEST = re.compile(r"[a-f0-9]{64}")
CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")
PROCESS = r"[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z0-9_]+)*(?::[A-Za-z0-9_.-]+)?"
DATE = re.compile(
    r"(?P<year>[0-9]{4}-)?[0-9]{2}-[0-9]{2}[ T][0-9]{2}:[0-9]{2}:[0-9]{2}"
    r"(?:\.[0-9]{1,9})?(?=\s|$|Z|[+-][0-9]{2}:?[0-9]{2})"
)
OFFSET = re.compile(r" ?(?:Z|[+-][0-9]{2}:?[0-9]{2})(?=\s|$)"
)
# Android threadtime, time/brief tags, and unadorned EventLog exports.
TAG = r"(?:(?:[0-9]+\s+[0-9]+\s+)?[VDIWEFAS][ /])?"
EVENT_ANR = re.compile(
    rf"{TAG}am_anr(?:\(\s*[0-9]+\s*\))?(?:\s*:\s*|\s+)"
    rf"(?:\[\s*[0-9]+\s*,\s*(?P<pid>[0-9]+)\s*,\s*(?P<process>{PROCESS})\s*,[^\r\n]*\]"
    rf"|ANR in (?P<simple>{PROCESS})(?=[\s:(]|$).*)$", re.ASCII
)
LOGCAT_ANR = re.compile(
    rf"{TAG}ActivityManager(?:\(\s*[0-9]+\s*\))?\s*:\s*ANR in ({PROCESS})(?=[\s:(]|$)", re.ASCII
)
EVENT_TAG = re.compile(rf"{TAG}(?:am|wm|input|battery|power|ssm)_[a-z0-9_]+(?:\(\s*[0-9]+\s*\))?(?=[:\s]|$)")
TRACE_HEADER = re.compile(r"-----\s+pid\s+([0-9]+)\s+at\s+(.*?)\s+-----$")
TRACE_END = re.compile(r"-----\s+end\s+[0-9]+\s+-----$")
CMD_LINE = re.compile(rf"Cmd line:\s*({PROCESS})$")
STACK = re.compile(r"(?:at\s+\S|native:\s+#|#\d+\s+pc\s)")
ISO_SEPARATOR = re.compile(r"^(\s*(?:-----\s+pid\s+[0-9]+\s+at\s+)?(?:[0-9]{4}-)?[0-9]{2}-[0-9]{2})T(?=[0-9]{2}:)")
LABEL = re.compile(r"[a-z][a-z0-9_]{0,63}")


class InvalidRequest(Exception):
    pass


@dataclass(frozen=True)
class RawLine:
    id: str
    number: int
    raw: str
    text: str

    def ref(self):
        return {"id": self.id, "line": self.number}

    def engine_text(self):
        return ISO_SEPARATOR.sub(r"\1 ", self.raw, count=1)


@dataclass(frozen=True)
class Stamp:
    raw: str
    time: datetime
    has_year: bool
    end: int

    def distance(self, other):
        if self.has_year != other.has_year or self.time.utcoffset() != other.time.utcoffset():
            return float("inf")
        return abs((self.time - other.time).total_seconds())


@dataclass(frozen=True)
class Anchor:
    line: RawLine
    stamp: Stamp
    kind: str
    process: str
    pid: str | None = None


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise InvalidRequest
        result[key] = value
    return result


def read_request():
    data = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
    if len(data) > MAX_REQUEST_BYTES:
        raise InvalidRequest
    try:
        req = json.loads(data.decode("utf-8"), object_pairs_hook=unique_object)
        if type(req) is not dict or req.keys() != {"protocol", "ticketKey", "evidence"} or req["protocol"] != PROTOCOL:
            raise InvalidRequest
        ticket, evidence = req["ticketKey"], req["evidence"]
        if type(ticket) is not str or len(ticket) > 120 or not TICKET.fullmatch(ticket):
            raise InvalidRequest
        if type(evidence) is not list or not 1 <= len(evidence) <= MAX_FILES:
            raise InvalidRequest
        total = 0
        files = {}
        for entry in evidence:
            if type(entry) is not dict or entry.keys() != {"id", "text", "sha256"}:
                raise InvalidRequest
            name, text, digest = entry["id"], entry["text"], entry["sha256"]
            if type(name) is not str or not ID.fullmatch(name) or name in files:
                raise InvalidRequest
            if type(text) is not str or not text.strip() or CONTROL.search(text):
                raise InvalidRequest
            if type(digest) is not str or not DIGEST.fullmatch(digest):
                raise InvalidRequest
            raw = text.encode("utf-8")
            total += len(raw)
            if total > MAX_BYTES or hashlib.sha256(raw).hexdigest() != digest:
                raise InvalidRequest
            files[name] = text
        return ticket, files
    except (ValueError, RecursionError):
        raise InvalidRequest from None


def record_stamp(text):
    match = DATE.match(text)
    if not match:
        return None
    raw = match[0]
    has_year = match["year"] is not None
    offset = OFFSET.match(text, match.end())
    normalized = raw.replace(" ", "T") + (offset[0].strip() if offset else "")
    try:
        time = datetime.fromisoformat(normalized if has_year else "2000-" + normalized)
    except ValueError:
        return None
    return Stamp(raw, time, has_year, offset.end() if offset else match.end())


def scan(files):
    records, anchors, traces = [], [], []
    occurrences = Counter()
    for name, text in files.items():
        section = None
        # Match the parent's LF / CRLF coordinates, not Python's broader splitlines().
        for number, raw in enumerate(text.split("\n"), 1):
            normalized = raw.strip()
            if normalized:
                occurrences[normalized] += 1
            if len(raw) > MAX_RECORD_CHARS:
                section = None
                continue
            line = RawLine(name, number, raw.rstrip("\r"), normalized)
            stamp = record_stamp(line.text)
            if TRACE_HEADER.fullmatch(line.text):
                section = [line]
                traces.append(section)
                continue
            if section is not None and stamp is None:
                section.append(line)
                if TRACE_END.fullmatch(line.text):
                    section = None
                continue
            section = None
            if stamp is None:
                continue
            body = line.text[stamp.end:].lstrip()
            if match := EVENT_ANR.fullmatch(body):
                anchors.append(Anchor(line, stamp, "event_log", match["process"] or match["simple"], match["pid"]))
            elif match := LOGCAT_ANR.match(body):
                anchors.append(Anchor(line, stamp, "logcat", match[1]))
            elif not re.search(r"\bam_anr\b", body, re.IGNORECASE):
                # Do not let the upstream substring-based EventLog anchor finder
                # reinterpret an unverified occurrence of the words 'am_anr'.
                records.append((line, stamp, "event_log" if EVENT_TAG.match(body) else "logcat"))
    return records, anchors, traces, occurrences


def linked_trace(anchor, traces, occurrences):
    matches = []
    for lines in traces:
        header = TRACE_HEADER.fullmatch(lines[0].text)
        stamp = record_stamp(header[2])
        commands = [line for line in lines if CMD_LINE.fullmatch(line.text)]
        if (stamp and stamp.distance(anchor.stamp) <= 60 and (not anchor.pid or header[1] == anchor.pid)
                and len(commands) == 1 and CMD_LINE.fullmatch(commands[0].text)[1] == anchor.process
                and occurrences[lines[0].text] == 1):
            matches.append((lines, stamp))
    return matches[0] if len(matches) == 1 else ([], None)


def make_package(ticket, anchor, records, trace):
    selected = defaultdict(list)
    # Bound upstream's broad logcat fallback fan-out. Include nearest context,
    # then restore source order so filtering sees each original stream in order.
    records = sorted(
        (row for row in records if row[1].distance(anchor.stamp) <= 240),
        key=lambda row: row[1].distance(anchor.stamp),
    )
    fallback_count = 0
    for line, stamp, kind in records:
        if len(selected[kind]) >= 1024:
            continue
        if anchor.kind == "logcat" and kind == "logcat" and any(
            token in line.text.lower() for token in ("am_anr", "anr", "timeout", "not responding", "activitymanager")
        ):
            if fallback_count >= 31:
                continue
            fallback_count += 1
        selected[kind].append((line, stamp))
    selected[anchor.kind].append((anchor.line, anchor.stamp))
    # EventLog's before-anchor filter stops at the anchor's logical position.
    # Merge dated shards by time, not by opaque ID or input ordering.
    selected = {
        kind: [line for line, _ in sorted(rows, key=lambda row: (
            row[1].time, row[0] == anchor.line, row[0].id, row[0].number,
        ))]
        for kind, rows in selected.items()
    }
    if trace:
        selected["trace"] = trace
    sources = {
        kind: {"path": kind, "content": "\n".join(line.engine_text() for line in lines), "readable": True}
        for kind, lines in selected.items() if lines
    }
    return {"package_id": ticket, "sources": sources}, selected


def project_events(group, anchor, selected, occurrences, trace_stamp):
    # An engine anchor may be filtered out of its timeline. Preserve it only
    # after independently verifying the exact report row that selected the group.
    events = [{"kind": "anr_reported", "timestamp": anchor.stamp.raw, "ref": anchor.line.ref()}]
    seen = {(anchor.line.id, anchor.line.number)}
    stacks = []
    for event in group["reconstruction"]["events"]:
        kind = event["eventType"]
        if event["certainty"] != "observed" or kind == "anr_reported" or not LABEL.fullmatch(kind):
            continue
        for ref in event["evidenceRefs"]:
            lines = selected.get(ref["sourceKind"], ())
            number = ref["lineNumber"]
            if (ref["coordinateSystem"] != "loaded-source-content" or ref["sourcePath"] != ref["sourceKind"]
                    or type(number) is not int or not 1 <= number <= len(lines)):
                continue
            line = lines[number - 1]
            coord = (line.id, line.number)
            if line.engine_text().strip() != ref["content"].strip() or occurrences[line.text] != 1 or coord in seen:
                continue
            if kind == "trace_snapshot":
                if not trace_stamp or not (TRACE_HEADER.fullmatch(line.text) or STACK.match(line.text)):
                    continue
                stamp = trace_stamp if TRACE_HEADER.fullmatch(line.text) else None
            else:
                stamp = record_stamp(line.text)
            seen.add(coord)
            item = {"kind": kind, "timestamp": stamp.raw if stamp else None, "ref": line.ref()}
            if kind == "trace_snapshot":
                if len(stacks) < 8:
                    stacks.append(item)
            elif len(events) < MAX_EVENTS:
                events.append(item)
    return events[:MAX_EVENTS - len(stacks)] + stacks


def reconstruct(ticket, files, engine_root):
    # -I deliberately omits the script directory. Only the installed resource
    # (or an explicit local CLI override) can provide the engine, never stdin.
    if not (engine_root / "anr_evidence" / "__init__.py").is_file():
        raise RuntimeError
    sys.path.insert(0, str(engine_root))
    from anr_evidence import AiContextOptions, build_ai_context, infer_anr_type

    records, anchors, traces, occurrences = scan(files)
    if not anchors or len(anchors) > MAX_INCIDENTS:
        return []
    identities = Counter((a.kind, a.stamp.time, a.stamp.has_year, a.process) for a in anchors)
    incidents = []
    for anchor in sorted(anchors, key=lambda a: (a.stamp.raw, a.line.id, a.line.number)):
        if occurrences[anchor.line.text] != 1 or identities[anchor.kind, anchor.stamp.time, anchor.stamp.has_year, anchor.process] != 1:
            return []
        if anchor.kind == "logcat" and any(
            a.kind == "event_log" and a.process == anchor.process and a.stamp.distance(anchor.stamp) <= 3 for a in anchors
        ):
            continue  # EventLog is the primary report of the same incident.
        trace, trace_stamp = linked_trace(anchor, traces, occurrences)
        package, selected = make_package(ticket, anchor, records, trace)
        # The unknown strategy recognizes an ActivityManager report without
        # depending on its reason. Infer the output type from the verified anchor
        # only, so evidence from a neighboring incident cannot set the type.
        kind = infer_anr_type({"sources": {anchor.kind: {"content": anchor.line.text}}})
        options = AiContextOptions(anr_type="unknown" if anchor.kind == "logcat" else kind, group_tolerance_seconds=0)
        result = build_ai_context(package, options)
        groups = [group for group in result.groups if group.get("anchor") and
                  (group["anchor"]["sourceKind"], group["anchor"]["line"]) == (anchor.kind, anchor.line.engine_text().strip())]
        if len(groups) != 1:
            return []
        incidents.append({"type": kind, "events": project_events(groups[0], anchor, selected, occurrences, trace_stamp)})
    return incidents


def main():
    parser = argparse.ArgumentParser(add_help=False, exit_on_error=False, allow_abbrev=False)
    parser.add_argument("--engine-root", type=Path, default=Path(__file__).resolve().parent)
    try:
        args, extras = parser.parse_known_args()
        if extras:
            raise InvalidRequest
        ticket, files = read_request()
        # Nothing except the protocol response or a generic error may leave this
        # process, including engine output or exceptions containing log text.
        with open(os.devnull, "w", encoding="utf-8") as sink, redirect_stdout(sink), redirect_stderr(sink):
            incidents = reconstruct(ticket, files, args.engine_root.resolve())
        print(json.dumps({"protocol": PROTOCOL, "incidents": incidents}, separators=(",", ":")))
        return 0
    except (InvalidRequest, argparse.ArgumentError):
        print("Invalid ANR adapter request.", file=sys.stderr)
    except Exception:
        print("ANR adapter failed.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
