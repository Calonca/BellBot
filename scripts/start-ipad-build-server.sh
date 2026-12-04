#!/bin/bash
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }

root=$(cd "$(dirname "$0")/.." && pwd -P)
cd "$root"
state="$root/.build-ipad-server"
mkdir -p "$state"
chmod 700 "$state"

interface=$(/sbin/route -n get default 2>/dev/null | awk '/interface:/ {print $2}') || interface=
lan_ip=$(/usr/sbin/ipconfig getifaddr "${interface:-en0}" 2>/dev/null) ||
  lan_ip=$(/usr/sbin/ipconfig getifaddr en0 2>/dev/null) || lan_ip=
host=${BUILD_HOST:-$lan_ip}
[[ -n "$host" ]] || fail "Could not detect the LAN IPv4 address. Set BUILD_HOST to the Mac's LAN IPv4 address."
valid_ip() {
  [[ "$1" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] &&
    /usr/bin/python3 -c 'import ipaddress, sys; sys.exit(0 if ipaddress.IPv4Address(sys.argv[1]) else 1)' "$1" 2>/dev/null
}
valid_ip "$host" || fail "BUILD_HOST must be an IPv4 address."
port=${BUILD_PORT:-8767}
[[ "$port" =~ ^[0-9]{1,5}$ ]] && (( 10#$port >= 1 && 10#$port <= 65535 )) || fail "BUILD_PORT must be between 1 and 65535."
local_name=$(/usr/sbin/scutil --get LocalHostName) || fail "Set the Mac's local hostname in System Settings > Sharing."
[[ "$local_name" =~ ^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$ ]] || fail "Invalid local hostname."
dns_name="$local_name.local"
derived=${BUILD_DERIVED_DATA:-$state/DerivedData}
mkdir -p "$derived"
derived=$(cd "$derived" && pwd -P)

# Serialize first-time creation, including starts from separate launchers.
lock="$state/.initializing"
mkdir "$lock" 2>/dev/null || fail "Another launcher is initializing credentials. If it was interrupted, remove $lock and retry."
cleanup() { rm -f "$lock/token" "$lock/key.pem" "$lock/cert.pem"; rmdir "$lock"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if [[ ! -e "$state/token" ]]; then
  /usr/bin/openssl rand -hex 20 > "$lock/token"
  mv "$lock/token" "$state/token"
fi
[[ -s "$state/token" ]] || fail "The existing token file is empty."
chmod 600 "$state/token"

cert="$state/cert.pem"
key="$state/key.pem"
if [[ ! -e "$cert" && ! -e "$key" ]]; then
  san="DNS:$dns_name,DNS:localhost,IP:127.0.0.1"
  if [[ -n "$lan_ip" && "$lan_ip" != 127.0.0.1 ]]; then san+=",IP:$lan_ip"; fi
  if [[ "$host" != "$lan_ip" && "$host" != 127.0.0.1 ]]; then san+=",IP:$host"; fi
  /usr/bin/openssl req -new -x509 -nodes -newkey rsa:2048 -sha256 -days 365 \
    -subj "/CN=$dns_name" -addext "subjectAltName=$san" -addext "extendedKeyUsage=serverAuth" \
    -keyout "$lock/key.pem" -out "$lock/cert.pem" 2>/dev/null || fail "Could not generate the TLS certificate."
  mv "$lock/key.pem" "$key"
  mv "$lock/cert.pem" "$cert"
fi
[[ -s "$cert" && -s "$key" ]] || fail "Incomplete TLS credentials in $state. Restore the original certificate and private key."
chmod 600 "$key" "$cert"
/usr/bin/openssl x509 -checkend 0 -noout -in "$cert" >/dev/null || fail "TLS certificate has expired or is invalid. Renew the credentials explicitly."
names=$(/usr/bin/openssl x509 -in "$cert" -noout -text | awk '/X509v3 Subject Alternative Name/ {getline; print; exit}')
case ",${names//[[:space:]]/}," in
  *",DNS:$dns_name,"*) ;;
  *) fail "Existing certificate does not cover $dns_name. Restore the previous local hostname or renew the credentials explicitly." ;;
esac
cleanup
trap - EXIT HUP INT TERM

url_host=$dns_name
if [[ "$host" == 127.0.0.1 ]]; then url_host=localhost; fi
printf 'https://%s:%s/\nToken file: %s\n' "$url_host" "$port" "$state/token"
/usr/bin/openssl x509 -in "$cert" -noout -sha256 -fingerprint
exec /usr/bin/python3 "$root/tools/ipad-build-server/server.py" \
  --state "$state" --host "$host" --port "$port" --derived-data "$derived"
