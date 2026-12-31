"""Keep the packaged diagnostic allowlist in sync without loading user settings."""
import ast
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
source = (ROOT / "native/Stages.swift").read_text()
stages = re.findall(r'^  case \w+ = "([a-z_.-]+)"$', source, re.M)
if not stages or len(stages) != source.count("case "):
    sys.exit("Expected one explicit diagnostic stage per line in native/Stages.swift")

path = ROOT / "assets/diagnostics.py"
text = path.read_text()
assignment = next(node for node in ast.parse(text).body if isinstance(node, ast.Assign)
                  and getattr(node.targets[0], "id", None) == "PASTE_MISMATCH_STAGES")
if "--update" in sys.argv:
    lines = text.splitlines(keepends=True)
    lines[assignment.lineno - 1:assignment.end_lineno] = [
        "PASTE_MISMATCH_STAGES = {\n", *(f'    "{stage}",\n' for stage in stages), "}\n"]
    path.write_text("".join(lines))
elif set(stages) != ast.literal_eval(assignment.value):
    sys.exit("Diagnostic stages changed. Run python3 scripts/check_stages.py --update")
