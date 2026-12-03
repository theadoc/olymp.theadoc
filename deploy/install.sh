#!/usr/bin/env bash
# Run as root on the VPS. deploy/deploy.sh copies this script and the binary over and calls it.
set -euo pipefail

usage="Usage: bash install.sh BINARY HOST"
binary=${1:?$usage}
host=${2:?$usage}
[[ $host =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*\.[a-zA-Z]{2,}$ ]]
[[ -d /etc/caddy/sites ]] || { echo "Prepare the host with theadoc-infra first." >&2; exit 1; }

install -d -m 0755 /opt/olymp
install -m 0755 "$binary" /opt/olymp/olymp.new
mv -f /opt/olymp/olymp.new /opt/olymp/olymp

# Settings the operator may change survive redeploys.
if [[ ! -f /etc/olymp.env ]]; then
    cat >/etc/olymp.env <<'ENV'
# OLYMP_SIGNUP=open allows new accounts. Restart olymp after changing it.
OLYMP_SIGNUP=closed
ENV
fi

cat >/etc/systemd/system/olymp.service <<'UNIT'
[Unit]
Description=olymp.theadoc account and relay service
After=network.target

[Service]
DynamicUser=yes
StateDirectory=olymp
StateDirectoryMode=0700
UMask=0077
EnvironmentFile=/etc/olymp.env
Environment=OLYMP_DATA=/var/lib/olymp
Environment=OLYMP_LISTEN=127.0.0.1:8787
ExecStart=/opt/olymp/olymp
Restart=on-failure
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable olymp
systemctl restart olymp
curl --fail --silent --show-error --retry 5 --retry-connrefused http://127.0.0.1:8787/ >/dev/null

cat >/etc/caddy/sites/olymp.caddy <<CADDY
$host {
    encode zstd gzip
    reverse_proxy 127.0.0.1:8787
}
CADDY
caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile
systemctl reload caddy
