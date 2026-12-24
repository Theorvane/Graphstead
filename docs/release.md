# Review and release

Implementation PRs target `dev`; release PRs promote reviewed `dev` to `main`.
Release evidence must identify exact source head, checks, independent reviewer and
reviewed head, unresolved findings, compatibility and rollback risks. Re-review
material changes. Readiness does not authorize merge, publication or deployment.

Before publication inspect all intended files, history/refs, issue/PR surfaces,
Actions logs/artifacts/caches and any hosted/package surfaces. Do not copy private
history or operational reports into a public repository. Confirm source/asset
rights, project license decision, third-party notices and secret-scan coverage.
Excluded/generated credentials and real data must remain outside release exports.

Use a tracked-file export and inspect its manifest; exclude `.git`, dependencies,
bundles, caches, secrets, archives, private reports, notes and test receipts.
Create/configure a repository or push only after explicit publication approval.
Maintainers must verify actual supported protection rules and emitted check names;
this document creates no protection settings.
