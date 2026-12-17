# Remote-Pairing Failure Artifacts

The exact `remote-access.spec.ts` phone pairing/live/artifact-review journey can retain a
structural JSON diagnostic after a failed or timed-out attempt. Failed attempts of a flaky
case remain eligible when `failOnFlakyTests` fails the shard. Successes and other journeys
in that file are excluded. Assertions, retries and timeouts remain unchanged.

Find `synthetic-failure-*/remote-phone.json` in the existing three-day artifact
`synthetic-browser-failure-<run-id>-<attempt>-shard-<shard>`. The historic artifact name also
covers the synthetic trace projections; the manifest identifies each file by size and hash.

The phone record contains an ordered action timeline (fixed method/class vocabulary,
start/end/duration, passed/failed/incomplete outcome, fixed error class), the index of the
last failed action, indices of interrupted actions, an attempt error class, encounter-order page identifiers, fixed lifecycle/navigation/websocket
event names when available in the trace, console counts by level, and the existing
checkbox helper's bounded timing and structural booleans/interceptor tag and role. On interception,
`interceptor.structure` names the hit element followed by at most three nearest ancestors. Each
entry contains a fixed tag and at most four distinct class tokens from
`scripts/remote-checkbox-classes.json`; unknown tags/classes become `other`. The browser helper,
CI reporter and retained projection each enforce this vocabulary independently. It covers toast,
sheet, menu, panel, notice and evidence-tile structure without retaining text, URLs, arbitrary
attributes or user content. Old captures without this field remain readable.
An incomplete action has no after record: it may be the action interrupted by test timeout.
The final failed action is not necessarily the checkbox or the root cause.

No raw trace ZIP, screenshots, videos, DOM, console/error text, URLs (including hashed
paths), request/response data, headers, cookies, storage or source is retained for this
journey. Network records and all trace resource members are ignored. Unknown fields are
never copied; malformed records, unsupported trace versions, oversized inputs/outputs or
unsafe attachment paths reject the attempt. Trace versions 9 and 10 are supported; the
phone-only ZIP member bound is 2048 (synthetic captures retain their bound of 128). No error-context attachment is required.
Existing synthetic-only trace handling is unchanged. The December 16–17 natural captures show an
intercepted checkbox and incomplete check, but only identify a DIV/SPAN. A local recurrence showed
the phone's empty descendant Requests panel covering the session's own evidence dock and making
its checkbox inert. The phone journey now waits for its seeded request on that dock instead of
opening the unrelated panel while request data is still arriving. Future retained failures can
distinguish allowlisted overlay and tile structures; unknown structures still appear as `other`
and cannot establish causality by themselves.
