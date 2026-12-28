# C2 isolated source component captures

Source head: `aaf3b09e2bc4ce3b7c623b77a4296c77c3f0f91a`.
The subsequent evidence-only commit adds these files; source hashes in
[verification.json](verification.json) identify every exercised C2 module/test.

The real Orca browser run passed 44 assertions. Two isolated browser profiles
shared the same synthetic Yjs seed; a third tab shared one profile to test
invalidation. All profiles/tabs and the loopback fixture server were removed.
No real account, Graphstead backend, full-service fixture or model/provider was
used. Frames, receipts and authorization were simulated; IndexedDB and browser
input/layout were real. Private-mode storage failure was injected, not a claim
that all browser privacy modes were tested. Composition/paste/history input
events were simulated where named; OS IME and real clipboard certification remain
unrun.

Manually inspected [1440 light](1440-light.png), [1440 dark](1440-dark.png),
[390 light](390-light.png) and [390 dark](390-dark.png). The fixture uses the
exported source/status components and existing Signal Magenta tokens with local
fixture CSS. It is not the integrated workspace or a C2 production enablement.
There is no horizontal page overflow. Twelve sampled body/editor/status text
ratios passed AA, minimum 16.11:1. This is not a full accessibility audit; integrated
focus/control contrast, screen-reader audio and workspace visual acceptance remain
separate gates. Console entries were empty. Source text language is unspecified;
component controls/help are English.

The browser tests cover concurrent source input/convergence, scoped local undo,
relative selection through CRLF projection, invalid-scalar recovery, real IDB
record/global bounds, scope/epoch/replica isolation, caller-mutation protection,
consent/revocation purge, generic cross-tab invalidation and draft clearing.
Synced in this fixture means simulated receipt plus snapshot catch-up only;
indexing is unknown and presence is unsupported.
