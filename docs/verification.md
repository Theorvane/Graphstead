# Verification policy

Run checks against the exact candidate revision or manifest being reviewed.
`make check` covers strict frontend types, architectural boundaries, pure rules,
lossless Markdown fixtures, Python tests and compilation. `make build` bundles the
web client and builds the container. `make acceptance` uses real disposable local
services and synthetic API/MCP checks. Browser changes require desktop/390px tests.

No historical private reports, screenshots, latency measurements, note IDs or
deployment observations are included. Record current sanitized aggregate results
in the PR, and retain detailed private test output outside the public source.
Report failures and unrun checks explicitly. Unit/build success is not equivalent
to real-service, browser, production-scale or penetration-test coverage.
