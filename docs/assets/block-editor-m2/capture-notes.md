# M2 synthetic editor captures

Before source: `299549d2a31068ec8764611d9f66d5114bbe8674`, whose application tree is the merged M1 tree. Captured through Orca's isolated browser against the receipt-owned loopback app on 2026-12-27, after real-service/API/access/setup suites. All visible pages and values are synthetic; no live library or real notes were accessed. No cookies, credentials, access files or private logs are included.

| Stage | Viewport | Light | Dark |
| --- | --- | --- | --- |
| Before | 1440×900 | [PNG](before-1440-light.png) | [PNG](before-1440-dark.png) |
| Before | 390×844 | [PNG](before-390-light.png) | [PNG](before-390-dark.png) |

After application: `ed00119136f9655cbb80776fd5205547dc261c87`; controller `9e9fbbdead90ed7c0c8c1b55538d786495df38eb` has the same application tree. The final PR head only adds evidence and is mapped in PR #33. Actual browser sizes were checked as 1440×900 and 390×844; these are original viewport PNGs, not edited or cropped.

| After viewport/theme | Overview | Slash | Selection | Code |
| --- | --- | --- | --- | --- |
| 1440×900 light | [PNG](after-1440-light.png) | [PNG](after-1440-light-slash.png) | [PNG](after-1440-light-selection.png) | [PNG](after-1440-light-code.png) |
| 1440×900 dark | [PNG](after-1440-dark.png) | [PNG](after-1440-dark-slash.png) | [PNG](after-1440-dark-selection.png) | [PNG](after-1440-dark-code.png) |
| 390×844 light | [PNG](after-390-light.png) | [PNG](after-390-light-slash.png) | [PNG](after-390-light-selection.png) | [PNG](after-390-light-code.png) |
| 390×844 dark | [PNG](after-390-dark.png) | [PNG](after-390-dark-slash.png) | [PNG](after-390-dark-selection.png) | [PNG](after-390-dark-code.png) |

All 20 original PNGs were opened and inspected for privacy, clipping, icons and errors. Code controls are visible on mobile; the code viewport intentionally scrolls long lines horizontally, verified through first/last-column keyboard movement, painted-caret bounds, and exact save/reload. Menus stay clear of fixed chrome. The after overview filters the synthetic workspace to its demo; code captures show the unfiltered synthetic navigation. Existing M1 Korean shell labels are retained; M2 controls are English and user data stays language-neutral.

The baseline's date suffix identifies a disposable note. The after title omits that suffix and adds a comment line to measure code syntax contrast; all visible note content is synthetic. Inactive server preview still shows table pipes/task markers; the screenshots make no new server-rendering claim. Long code lines remain intact in source. Failed/provisional captures from earlier iterations are excluded.

The 78 computed contrast samples all pass: minimum text 6.01:1 (required 4.5), minimum control/focus 4.21:1 (required 3). [Verification and PNG hashes](verification.json) include exact source/controller mapping, viewport measurements and the 144 real-matrix assertions. No OS screen-reader audio, real IME, touch-drag or cross-browser certification is claimed.

The owned baseline project `graphstead-acceptance-f997911c`, its receipt/temp directory, browser profile/tab and TLS-validating bridge were removed after capture. Exact-project queries confirmed zero containers, volumes and networks. No shared runtime, trust store or Docker context was changed.

Final project `graphstead-acceptance-6384727b` was also receipt-cleaned with zero owned containers, volumes and networks, root removed, browser profiles/tabs/bridges closed and the slot explicitly released. The historical lock's cause remains unresolved; it did not recur in the final fixture.
