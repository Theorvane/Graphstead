# Fresh isolated setup

For local development use the disposable loopback-only acceptance harness in
[development.md](development.md). It generates random test credentials and TLS
material in a protected temporary directory; it does not target a live install.

Production installation requires an independently reviewed target, network policy,
TLS identity, credential provisioning, backup/restore plan and operator approval.
No deployment destination, IP, hostname, account, credential or storage path is
defined by this repository. Example placeholders such as `https://wiki.example.invalid`
and `/srv/graphstead-example` must be replaced deliberately in private operator
configuration, never committed with real values.

`compose.yml` describes the service topology and requires caller-provided `.env`
values and secret files. `scripts/bootstrap.py` can generate fresh random access
material only in its explicit `/setup` mount; it refuses an existing `.env`.
`scripts/tls.sh` creates test/operator-managed TLS material for an explicit IP.
These helpers do not configure an external firewall or ingress. Never start this
stack on an existing data directory without a separate migration/recovery review.

Keep `.env`, `secrets/`, private keys and access JSON owner-only and outside Git.
Protect the generated owner access file and remove obsolete copies after rotation.
Never expose database, graph or object-store ports. Do not disable TLS verification.
No shared identity, public signup or remote administration endpoint is provisioned.
