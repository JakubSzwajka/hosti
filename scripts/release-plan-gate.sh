#!/usr/bin/env bash
set -euo pipefail
umask 077
file="${1:?plan file required}"
stack="${2:-alchemy/hosti}"
case "$stack" in alchemy/hosti) allowed=('hosti' 'hosti-hetzner-manager');; alchemy/landing) allowed=('hosti-landing' 'hetzner-manager');; *) printf 'Plan rejected\n' >&2; exit 1;; esac
[[ -f "$file" && ! -L "$file" ]] || { printf 'Plan unavailable\n' >&2; exit 1; }
status=0
summary="$(python3 - "$file" "$stack" "${ALLOW_DESTRUCTIVE:-false}" "${allowed[0]}" "${allowed[1]}" 2>/dev/null <<'PY'
import re, sys
from pathlib import Path
if sys.argv[3] not in ('true', 'false'):
    sys.exit(2)
allow = sys.argv[3] == 'true'
text = re.sub(r'\x1b\[[0-?]*[ -/]*[@-~]', '', Path(sys.argv[1]).read_text())
stack_root = sys.argv[2].split('/')[-1]
allowed = set(sys.argv[4:6])
aliases = {name: name for name in allowed}
aliases.update({f'{stack_root}/{name}': name for name in allowed})
envelope = re.compile(r'\[\d{2}:\d{2}:\d{2}\.\d{3}\] (TRACE|DEBUG|INFO|WARN|ERROR|FATAL): (.*)')
row = re.compile(r'\[([^\]]+)\] (noop|create|update|adopted|replace|delete|orphaned)(?: \((?:local|remote|local → remote)\))?')
rows = []
summary = []
for line in text.splitlines():
    line = line.rstrip('\r')
    match = envelope.fullmatch(line)
    if not match:
        if re.match(r'\s*(\[|Plan:|hosti/)', line):
            sys.exit(2)
        continue
    level, payload = match.groups()
    if level in ('TRACE', 'DEBUG', 'WARN'):
        continue
    if level != 'INFO':
        sys.exit(2)
    if payload.startswith('Plan:'):
        summary.append(payload[5:].strip())
    elif payload.startswith('['):
        found = row.fullmatch(payload)
        if not found or found.group(1) not in aliases:
            sys.exit(2)
        rows.append((aliases[found.group(1)], found.group(2)))
names = [name for name, _ in rows]
if len(summary) != 1 or len(names) != len(set(names)) or set(names) != allowed:
    sys.exit(2)
counts = {}
for _, action in rows:
    if action != 'noop':
        counts[action] = counts.get(action, 0) + 1
order = ('create', 'update', 'adopted', 'replace', 'delete', 'orphaned')
expected = ', '.join(f'{counts[action]} to {action}' for action in order if action in counts) or 'no changes'
if summary[0] != expected:
    sys.exit(2)
requires_approval = any(
    action not in ('update', 'noop') if sys.argv[2] == 'alchemy/hosti'
    else action in ('delete', 'replace', 'orphaned')
    for _, action in rows
)
if requires_approval and not allow:
    sys.exit(3)
print('Plan: ' + summary[0])
for name, action in rows:
    print(f'[{name}] {action}')
PY
)" || status=$?
case "$status" in
  0) printf '%s\n' "$summary" ;;
  3) printf 'Plan requires destructive approval\n' >&2; exit 1 ;;
  *) printf 'Plan rejected\n' >&2; exit 1 ;;
esac
