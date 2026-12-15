#!/bin/bash
set -euo pipefail
if [[ ! -s /etc/pomerium/user_ca.pub ]]; then
  echo "missing Pomerium user CA at /etc/pomerium/user_ca.pub" >&2
  exit 1
fi
install -d -m 755 /run/sshd
exec /usr/sbin/sshd -D -e
