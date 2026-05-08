#!/usr/bin/env bash
# Gretl daemon pipeline check
# Runs as part of CI or before publishing to npm.
# Exits 0 on pass, 1 on any failure.

set -euo pipefail

BASE="http://127.0.0.1:27892"
PASS=0
FAIL=0

ok()   { echo "  ✓ $1"; PASS=$((PASS+1)); }
fail() { echo "  ✗ $1"; FAIL=$((FAIL+1)); }

echo ""
echo "Gretl daemon pipeline check"
echo "────────────────────────────"

# ── 1. Config file is valid JSON object ───────────────────────────────────────
echo ""
echo "1. Config integrity"
CONFIG="$HOME/.gretl/config.json"

if [ ! -f "$CONFIG" ]; then
  fail "~/.gretl/config.json does not exist"
else
  TYPE=$(node -e "
    try {
      const raw = require('fs').readFileSync('$CONFIG','utf8');
      const v = JSON.parse(raw);
      if (!v || typeof v !== 'object' || Array.isArray(v)) { process.stdout.write('bad'); }
      else { process.stdout.write('ok'); }
    } catch(e) { process.stdout.write('bad'); }
  ")
  if [ "$TYPE" = "ok" ]; then
    ok "config.json is a valid JSON object"
  else
    fail "config.json is corrupt or not an object (got: $(cat $CONFIG | head -c 40))"
  fi
fi

# ── 2. Stop any running daemon ─────────────────────────────────────────────────
echo ""
echo "2. Daemon lifecycle"
gr daemon stop 2>/dev/null || true
sleep 0.5

# Confirm it's stopped
if curl -s --max-time 1 "$BASE/health" >/dev/null 2>&1; then
  fail "Daemon still responding after stop"
else
  ok "Daemon is stopped before test"
fi

# ── 3. Start daemon and verify it's immediately reachable ─────────────────────
gr daemon start

# Poll for up to 3s
READY=false
for i in $(seq 1 15); do
  if curl -s --max-time 1 "$BASE/health" >/dev/null 2>&1; then
    READY=true
    break
  fi
  sleep 0.2
done

if [ "$READY" = "true" ]; then
  ok "Daemon reachable immediately after 'gr daemon start'"
else
  fail "Daemon not reachable within 3s of starting"
fi

# ── 4. gr list works right after start (no sleep required) ────────────────────
OUTPUT=$(gr list 2>&1 || true)
if echo "$OUTPUT" | grep -q "Cannot connect"; then
  fail "'gr list' failed immediately after daemon start: $OUTPUT"
else
  ok "'gr list' works immediately after daemon start"
fi

# ── 5. Daemon PID file exists and matches a live process ──────────────────────
PID_FILE="$HOME/.gretl/daemon.pid"
if [ ! -f "$PID_FILE" ]; then
  fail "PID file missing"
else
  PID=$(cat "$PID_FILE")
  if kill -0 "$PID" 2>/dev/null; then
    ok "PID file exists and process $PID is alive"
  else
    fail "PID file exists but process $PID is dead"
  fi
fi

# ── 6. Health endpoint returns expected shape ──────────────────────────────────
HEALTH=$(curl -s --max-time 2 "$BASE/health" 2>/dev/null || echo "{}")
if echo "$HEALTH" | node -e "
  let d=''; process.stdin.on('data',c=>d+=c).on('end',()=>{
    try { const v=JSON.parse(d); process.exit(v.ok===true?0:1); }
    catch(e){ process.exit(1); }
  });
" 2>/dev/null; then
  ok "Health endpoint returns {ok:true}"
else
  fail "Health endpoint did not return {ok:true} (got: $HEALTH)"
fi

# ── 7. Config survives a daemon restart without corruption ────────────────────
echo ""
echo "3. Config corruption resilience"

# Write a known good config
node -e "
  const fs = require('fs'), path = require('path'), os = require('os');
  const f = path.join(os.homedir(), '.gretl', 'config.json');
  const cfg = { watched:[9876], names:{'9876':'Test Port'}, commands:{}, cwds:{}, groups:{}, links:{}, refresh_interval:3, theme:'dark', alert_on_drop:false };
  fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
"

gr daemon stop 2>/dev/null || true
sleep 0.3
gr daemon start

sleep 0.5

# Check config is still a valid object (not overwritten with [])
TYPE2=$(node -e "
  try {
    const raw = require('fs').readFileSync(require('path').join(require('os').homedir(), '.gretl', 'config.json'),'utf8');
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) { process.stdout.write('bad'); }
    else { process.stdout.write(v.names && v.names['9876'] === 'Test Port' ? 'ok' : 'lost'); }
  } catch(e) { process.stdout.write('bad'); }
")

if [ "$TYPE2" = "ok" ]; then
  ok "Config preserved correctly across daemon restart"
elif [ "$TYPE2" = "lost" ]; then
  fail "Config was overwritten with empty defaults on daemon restart"
else
  fail "Config corrupted on daemon restart"
fi

# Clean up test port
node -e "
  const fs = require('fs'), path = require('path'), os = require('os');
  const f = path.join(os.homedir(), '.gretl', 'config.json');
  try {
    const cfg = JSON.parse(fs.readFileSync(f,'utf8'));
    cfg.watched = cfg.watched.filter(p => p !== 9876);
    delete cfg.names['9876'];
    fs.writeFileSync(f, JSON.stringify(cfg, null, 2));
  } catch(e) {}
" 2>/dev/null || true

# ── Summary ───────────────────────────────────────────────────────────────────
echo ""
echo "────────────────────────────"
echo "  Passed: $PASS  Failed: $FAIL"
echo ""

if [ "$FAIL" -gt 0 ]; then
  echo "FAIL — $FAIL check(s) did not pass."
  exit 1
else
  echo "PASS — all checks passed."
  exit 0
fi
