"""Prepare read-only annotated source text for the browser. Never run the labs."""
from pathlib import Path
import json
import re

ROOT = Path(__file__).resolve().parent
LESSONS = ROOT / "lessons"
# Keep the extracts tied to actual function boundaries. No credential defaults.
HELPERS = {
    1: ["wait_for_primary_change", "wait_for_writer_ack"],
    2: ["start_checksum_writers", "verify_checksummed_writes"],
    3: ["print_replication_status"],
    4: ["start_checksum_writers", "wait_for_writer_ack", "verify_checksummed_writes"],
    5: ["get_standbys"],
    6: ["cmd_s3_stats"],
    7: ["get_pod_netns", "wait_for_writer_ack"],
    8: ["cmd_redpanda_produce", "cmd_redpanda_copy", "cmd_single_insert"],
    9: ["cmd_chaos_writers", "cmd_dump_keys"],
    10: ["cmd_throughput", "cmd_chaos_writers"],
}

def excerpt(path, function=None):
    text = (ROOT / path).read_text()
    first = 1
    if function:
        start = re.search(r"^(?:def )?" + function + r"\(", text, re.M)
        if not start:
            raise ValueError(function)
        first = text.count("\n", 0, start.start()) + 1
        text = re.split(r"\n(?:def \w+\(|[a-z_]+\(\) [({])", text[start.start():], maxsplit=1)[0]
        if path.endswith(".sh"):
            text = text[:max(text.rfind("\n}"), text.rfind("\n)")) + 2]
    return dict(file=path, first=first, title=function or path.name, text=text.rstrip())

pack = {}
for number, functions in HELPERS.items():
    script, = (ROOT / 'labs').glob(f'{number:02d}-*.sh')
    pack[number] = [excerpt(script.relative_to(ROOT))]
    for name in functions:
        pack[number].append(excerpt("lib/bench.py" if name.startswith("cmd_") else "lib/common.sh", name))
(LESSONS / "sources.json").write_text(json.dumps(pack, default=str, ensure_ascii=False, indent=2) + "\n")
