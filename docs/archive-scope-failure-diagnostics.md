# Archive Scope Failure Diagnostics

The original mobile Scope timeout in #5515 remains unresolved. Search-response barriers,
delayed focus restoration, complete-path CPU throttling and three cold Vite cache trials
did not reproduce that failure. A controlled Vite reload produced the same missing-option
signature, but this does not establish that the historical failure involved a reload.

Playwright forwards Vite stdout to reporters. Since GitHub's reporter hides it, the diagnostic
reporter emits only fixed startup, dependency-optimization and page-reload markers in CI logs,
omitting dependency names, paths and other payload. Previously stdout was discarded by default.

Only `archived-session-id.spec.ts` installs the Scope observer. When its Scope option click
fails, the original error is rethrown unchanged. During `afterEach`, with a separate teardown
budget, it samples the page for at most 500ms and emits one `archive-scope-diagnostic` marker.
Passing option clicks emit nothing. Failed attempts remain visible even if a retry passes.

The marker contains schema version 1, the main-frame navigation count since test setup
(including same-document navigations), elapsed milliseconds at entry to `chooseScope` and
failure, snapshot availability, sheet/listbox presence, the trigger's expanded state, and
the last observed dismissal event since the current Scope list opened. It resets on every
new Scope list mount. This event is a candidate,
not proof of which handler closed the current list. Values are fixed enums, booleans and
bounded numbers. An unavailable snapshot has false presence placeholders and unavailable
expanded/event values; it must not be read as proof that controls were absent.

The existing CI diagnostic reporter independently validates the exact schema, rejecting
unknown keys, types, enum values and out-of-range numbers. No labels, field values, URLs,
identifiers, DOM, stacks or arbitrary text are included. No artifact admission, sanitizer
policy, upload paths, traces, screenshots, retries, assertions or action timeouts change.

These diagnostics improve attribution of a future failure. They do not meet #5515's first
two acceptance criteria: a proven original cause and a deterministic reproduction of it.
