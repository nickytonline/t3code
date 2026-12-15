#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
LOCAL="$ROOT/.local"
CA="$LOCAL/tls.crt"
OUT="${POMERIUM_TEST_OUT:-$LOCAL/integration.log}"
mkdir -p "$LOCAL"
exec > >(tee "$OUT") 2>&1

fail=0
note() { printf '%s\n' "$*"; }
check() {
  local name="$1" want="$2" got="$3"
  if [[ "$got" == "$want" ]]; then
    note "PASS $name ($got)"
  else
    note "FAIL $name want=$want got=$got"
    fail=1
  fi
}

"$ROOT/up"
trap '"$ROOT/down"' EXIT

for _ in $(seq 1 40); do
  if curl -sf --max-time 1 http://127.0.0.1:3773/api/auth/session >/dev/null; then
    break
  fi
  sleep 0.5
done

password_for() {
  python3 - "$1" "$ROOT/realm/pomerium-realm.json" <<'PY'
import json, sys
username, path = sys.argv[1], sys.argv[2]
realm = json.load(open(path))
for user in realm["users"]:
    if user["username"] == username:
        print(user["credentials"][0]["value"])
        break
else:
    raise SystemExit(f"no seeded user {username}")
PY
}

cookie_for() {
  local username="$1" password="$2"
  python3 "$ROOT/test/login.py" \
    "https://t3.localhost.pomerium.io/api/auth/session" \
    "$username" "$password" "$CA"
}

http_status() {
  local cookie="$1"
  curl -sS -o "$LOCAL/body.txt" -w '%{http_code}' \
    --cacert "$CA" \
    -H "Cookie: _pomerium=${cookie}" \
    "https://t3.localhost.pomerium.io/api/auth/session" || true
}

ssh_status() {
  local username="$1" password="$2"
  local key="$LOCAL/ssh-${username}"
  local known="$LOCAL/known_hosts"
  local typescript="$LOCAL/ssh-${username}.ts"
  if [[ ! -f "$key" ]]; then
    ssh-keygen -q -t ed25519 -N "" -f "$key"
  fi
  : >"$typescript"
  timeout 40 script -qefc "ssh -tt -i $key -p 2222 -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$known -o IdentitiesOnly=yes agent@shell@127.0.0.1 true" "$typescript" >/dev/null 2>&1 &
  local spid=$!
  local url="" i
  for i in $(seq 1 30); do
    url="$(tr -d '\r' <"$typescript" 2>/dev/null | grep -o 'https://[^ ]*user_code=[A-Za-z0-9_-]*' | head -n 1 || true)"
    if [[ -n "$url" ]]; then
      break
    fi
    if ! kill -0 "$spid" 2>/dev/null; then
      break
    fi
    sleep 0.2
  done
  if [[ -n "$url" ]]; then
    node "$ROOT/test/browser-login.mjs" "$url" "$username" "$password" >/dev/null
  fi
  kill "$spid" 2>/dev/null || true
  wait "$spid" 2>/dev/null || true
  if timeout 15 ssh -i "$key" -p 2222 \
    -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$known" \
    -o IdentitiesOnly=yes \
    -o BatchMode=yes \
    agent@shell@127.0.0.1 printf 'ssh-ok' >"$LOCAL/ssh.out" 2>"$LOCAL/ssh.err"; then
    if grep -q 'ssh-ok' "$LOCAL/ssh.out"; then
      echo allow
      return
    fi
  fi
  echo deny
}

python3 - "$ROOT/test/personas.json" <<'PY' >"$LOCAL/cases.tsv"
import json, sys
personas = json.load(open(sys.argv[1]))
for name, persona in personas.items():
    print("\t".join([name, persona["username"], persona["web"], persona["ssh"], persona["mosh"]]))
PY

while IFS=$'\t' read -r -u 3 name username web ssh mosh; do
  password="$(password_for "$username")"
  if ! cookie="$(cookie_for "$username" "$password")"; then
    note "FAIL $name login"
    fail=1
    continue
  fi
  status="$(http_status "$cookie")"
  if [[ "$web" == "allow" ]]; then
    if [[ "$status" == "200" || "$status" == "502" ]]; then
      note "PASS $name web status=$status"
    else
      note "FAIL $name web want allow got status=$status"
      fail=1
    fi
    if [[ "$status" == "200" ]]; then
      python3 - "$LOCAL/body.txt" "$name" <<'PY' || fail=1
import json, sys
body, name = sys.argv[1], sys.argv[2]
doc = json.load(open(body))
if doc.get("authenticated") is True:
    print(f"PASS {name} jwt-session")
else:
    print(f"FAIL {name} jwt-session authenticated={doc.get('authenticated')}")
    raise SystemExit(1)
PY
    fi
  else
    if [[ "$status" == "403" ]]; then
      note "PASS $name web denied"
    else
      note "FAIL $name web want deny got status=$status"
      fail=1
    fi
  fi
  got_ssh="$(ssh_status "$username" "$password")"
  check "$name ssh" "$ssh" "$got_ssh"
  if [[ "$mosh" == "allow" && "$got_ssh" == "allow" ]]; then
    pkill -f 'mosh-server' >/dev/null 2>&1 || true
    bootstrap="$(ssh -i "$LOCAL/ssh-${username}" -p 2222 -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile="$LOCAL/known_hosts" agent@shell@127.0.0.1 'export LC_ALL=C.UTF-8 LANG=C.UTF-8; mosh-server new -p 60001' || true)"
    export MOSH_KEY="$(printf '%s\n' "$bootstrap" | awk '/MOSH CONNECT/ { print $4; exit }')"
    export POMERIUM_USER="$username" POMERIUM_PASSWORD="$password"
    if [[ -n "$MOSH_KEY" ]] && python3 "$ROOT/test/mosh-roundtrip.py" | tee "$LOCAL/mosh.out" | grep -q 'ECHO True'; then
      note "PASS $name mosh"
    else
      note "FAIL $name mosh"
      fail=1
    fi
  fi
done 3<"$LOCAL/cases.tsv"

# A request that never presents a valid assertion does not become a session.
if curl -sf --max-time 2 http://127.0.0.1:3773/api/auth/session >"$LOCAL/direct.json"; then
  python3 - "$LOCAL/direct.json" <<'PY' || fail=1
import json, sys
doc = json.load(open(sys.argv[1]))
print("PASS direct-missing-assertion" if doc.get("authenticated") is False else "FAIL direct-missing-assertion")
raise SystemExit(0 if doc.get("authenticated") is False else 1)
PY
  code="$(curl -sS -o "$LOCAL/bad.json" -w '%{http_code}' --max-time 2 \
    -H 'X-Pomerium-Jwt-Assertion: not-a-jwt' \
    http://127.0.0.1:3773/api/auth/session || true)"
  python3 - "$LOCAL/bad.json" "$code" <<'PY' || fail=1
import json, sys
body, code = sys.argv[1], sys.argv[2]
try:
    doc = json.load(open(body))
except json.JSONDecodeError:
    print(f"FAIL bad-assertion status={code}")
    raise SystemExit(1)
ok = doc.get("authenticated") is False
print("PASS bad-assertion" if ok else f"FAIL bad-assertion authenticated={doc.get('authenticated')}")
raise SystemExit(0 if ok else 1)
PY
else
  note "FAIL t3 session endpoint was not reachable on 127.0.0.1:3773"
  fail=1
fi

note "integration finished fail=$fail"
exit "$fail"
