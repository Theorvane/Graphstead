# M2 block editor

Issue #32. Base: `784e7fd73233219b369884f0f89cf24c40972be2` (merged M1 #23); docs #28 is merged. The 12-character owner policy is preserved by ancestry. Frontend-only scope, no C1/C2 protocol changes.

## Architecture and compatibility plan

The existing editor parses canonical Markdown into byte-ranged rows. Only the active supported slice mounts Milkdown Crepe 7.26.1 over ProseMirror; unsupported slices use a textarea. Serialization replaces only the active range. Keep this architecture, whole-session command resolution and pending insertion separator semantics.

Use the installed Crepe supported feature configuration and official documentation/source for menus, selection toolbar and CodeMirror. Gutter commands operate on canonical rows with keyboard alternatives. No raw HTML or unsupported extension may be normalized into a different Markdown feature. Callout/toggle support remains subject to exact compatibility verification; record explicit deferrals rather than expose nonfunctional commands.

## Verification

Implementation, before/after captures, exact tested heads, CI and independent review evidence pending. Real-service acceptance requires the coordinator stack slot; no existing or live system is accessed.
