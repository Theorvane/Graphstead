#!/bin/sh
set -eu
umask 077
: "${WIKI_IP:?Set the dedicated LAN IPv4 address}"
mkdir -p secrets/tls
test ! -e secrets/tls/ca.key
openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -subj '/CN=LLM Wiki Private CA' -keyout secrets/tls/ca.key -out secrets/tls/ca.crt 2>/dev/null
openssl req -newkey rsa:3072 -nodes -subj '/CN=LLM Wiki' -keyout secrets/tls/server.key -out secrets/tls/server.csr 2>/dev/null
printf 'subjectAltName=IP:%s\nextendedKeyUsage=serverAuth\n' "$WIKI_IP" > secrets/tls/extensions
openssl x509 -req -in secrets/tls/server.csr -CA secrets/tls/ca.crt -CAkey secrets/tls/ca.key -CAcreateserial -days 365 -extfile secrets/tls/extensions -out secrets/tls/server.crt 2>/dev/null
echo 'Created private CA and LAN certificate under secrets/tls; trust only ca.crt on owner devices.'
