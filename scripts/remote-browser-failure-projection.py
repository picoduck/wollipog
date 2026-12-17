"""Strict structural projection for the single remote-pairing phone journey.

No raw strings, DOM, resources, selectors, URLs, logs or network payloads are retained.
Trace IDs are replaced by encounter-order integers, never hashes of private material.
"""
import json
import math
import re
import zipfile
from pathlib import Path

PHONE_TEST = "a fresh phone follows the generated HTTPS pairing link, connects live, and reviews an artifact"
METHODS = set("goto click check fill press evaluate waitForSelector isVisible count getAttribute close newPage newContext screenshot toBeVisible toBeEnabled toBe toContain".split())
CLASSES = {"Page", "Frame", "Locator", "BrowserContext", "Browser", "Test", "Expect"}
ERRORS = {"Error", "TimeoutError", "AssertionError", "TargetClosedError"}
EVENTS = {"page", "close", "crash", "load", "domcontentloaded", "frameAttached", "frameDetached", "navigated", "webSocketCreated", "webSocketOpened", "webSocketClosed", "webSocketError"}
LEVELS = {"log", "debug", "info", "error", "warning", "warn", "trace", "assert"}
TAGS = set("DIV SPAN INPUT LABEL BUTTON DIALOG SECTION MAIN ASIDE HEADER FOOTER SVG PATH other".split())
ROLES = set("dialog button checkbox region complementary alert status redacted".split())
STRUCTURAL_CLASSES = set(json.loads(Path(__file__).with_name("remote-checkbox-classes.json").read_text()))


def numeric(value):
    return value if type(value) in (int, float) and 0 <= value <= 1e15 and math.isfinite(value) else None


def checkbox_diagnostics(result):
    # The JSON reporter stores stdout as text or base64 buffers. Drop buffers rather than
    # decode arbitrary output; the existing helper writes strings. Bound before joining.
    chunks = result.get("stdout", [])
    if not isinstance(chunks, list):
        return []
    text = "".join(item["text"] for item in chunks if isinstance(item, dict) and
                   isinstance(item.get("text"), str) and len(item["text"]) <= 16384)[:65536]
    projected = []
    for line in text.splitlines():
        marker = "artifact-checkbox-diagnostic "
        if not line.startswith(marker) or len(line) > 2048:
            continue
        try:
            value = json.loads(line[len(marker):])
        except ValueError:
            continue
        if not isinstance(value, dict) or value.get("trigger") not in ("slow", "failed"):
            continue
        timing = value.get("roundTripMs")
        if timing != "timed out" and numeric(timing) is None:
            continue
        clean = {"trigger": value["trigger"], "roundTripMs": timing}
        if value.get("unavailable") is True:
            clean["unavailable"] = True
        state = value.get("checkbox")
        if isinstance(state, dict):
            clean["checkbox"] = {key: state[key] for key in
                ("missing", "detached", "hidden", "disabled", "unstable", "intercepted") if type(state.get(key)) is bool}
            hit = state.get("interceptor")
            if isinstance(hit, dict):
                clean["checkbox"]["interceptor"] = {
                    "tagName": hit.get("tagName") if isinstance(hit.get("tagName"), str) and hit["tagName"] in TAGS else None,
                    "role": hit.get("role") if isinstance(hit.get("role"), str) and hit["role"] in ROLES else None,
                    "dataTestId": "redacted" if hit.get("dataTestId") == "redacted" else None,
                }
                structure = hit.get("structure")
                if isinstance(structure, list):
                    nodes = []
                    for node in structure[:4]:
                        node = node if isinstance(node, dict) else {}
                        tag = node.get("tagName")
                        classes = node.get("classes")
                        safe_classes = []
                        for name in classes if isinstance(classes, list) else []:
                            name = name if isinstance(name, str) and name in STRUCTURAL_CLASSES else "other"
                            if name not in safe_classes:
                                safe_classes.append(name)
                            if len(safe_classes) == 4:
                                break
                        nodes.append({"tagName": tag if isinstance(tag, str) and tag in TAGS else "other",
                                      "classes": safe_classes})
                    clean["checkbox"]["interceptor"]["structure"] = nodes
        projected.append(clean)
    return projected[:8]


def project(source, result, limits):
    if source.stat().st_size > limits["MAX_INPUT"]:
        raise ValueError("trace input size limit")
    actions, events, consoles, ids = [], [], {}, {}
    pending = {}

    def identifier(value):
        if not isinstance(value, str):
            return None
        if value not in ids:
            ids[value] = len(ids) + 1
        return ids[value]

    with zipfile.ZipFile(source) as archive:
        entries = archive.infolist()
        if len(entries) > limits["MAX_REMOTE_ENTRIES"] or sum(e.file_size for e in entries) > limits["MAX_EXPANDED"]:
            raise ValueError("archive expansion limit")
        traces = [e for e in entries if re.fullmatch(r"(?:\d+-)?(?:trace|test)\.trace", e.filename)]
        if not traces:
            raise ValueError("missing trace records")
        records = 0
        for entry in traces:
            # call IDs are scoped to a trace stream.
            pending.clear()
            with archive.open(entry) as stream:
                while line := stream.readline(limits["MAX_LINE"] + 1):
                    records += 1
                    if len(line) > limits["MAX_LINE"] or records > limits["MAX_RECORDS"]:
                        raise ValueError("trace record limit")
                    raw = json.loads(line)
                    if not isinstance(raw, dict):
                        raise ValueError("invalid trace record")
                    kind = raw.get("type")
                    if kind == "context-options" and raw.get("version") not in (9, 10):
                        raise ValueError("unsupported trace version")
                    if kind == "before":
                        action = {"action": raw.get("method") if raw.get("method") in METHODS else "other",
                                  "class": raw.get("class") if raw.get("class") in CLASSES else "other",
                                  "startTime": numeric(raw.get("startTime")), "endTime": None,
                                  "durationMs": None, "outcome": "incomplete",
                                  "page": identifier(raw.get("pageId"))}
                        actions.append(action)
                        if isinstance(raw.get("callId"), str):
                            pending[raw["callId"]] = action
                    elif kind == "after" and isinstance(raw.get("callId"), str):
                        action = pending.pop(raw["callId"], None)
                        if action is not None:
                            action["endTime"] = numeric(raw.get("endTime"))
                            if action["startTime"] is not None and action["endTime"] is not None:
                                action["durationMs"] = numeric(action["endTime"] - action["startTime"])
                            action["outcome"] = "failed" if raw.get("error") else "passed"
                            if raw.get("error"):
                                error = raw["error"]
                                name = error.get("name") if isinstance(error, dict) else None
                                action["errorClass"] = name if name in ERRORS else "Error"
                    elif kind == "event" and raw.get("method") in EVENTS:
                        events.append({"event": raw["method"], "time": numeric(raw.get("time")),
                                       "page": identifier(raw.get("pageId"))})
                    elif kind == "console":
                        level = raw.get("messageType")
                        level = level if level in LEVELS else "other"
                        consoles[level] = consoles.get(level, 0) + 1
    actions.sort(key=lambda action: action["startTime"] if action["startTime"] is not None else 1e16)
    interrupted = [index for index, action in enumerate(actions) if action["outcome"] == "incomplete"]
    failed = [index for index, action in enumerate(actions) if action["outcome"] == "failed"]
    return {"schema": 1, "journey": "remote-pairing-phone", "status": result["status"],
            "actions": actions, "finalFailingAction": failed[-1] if failed else None,
            "interruptedActions": interrupted,
            "attemptErrorClass": "TimeoutError" if result["status"] == "timedOut" else "Error",
            "events": events, "consoleCounts": consoles, "checkboxDiagnostics": checkbox_diagnostics(result)}
