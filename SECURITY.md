# Security

Use [GitHub Private Vulnerability Reporting](https://github.com/Corvo-hq/open-qa/security/advisories/new) (preferred), or email support@corvoai.io.
Maintainers must verify that both channels work before public release. Do not
post vulnerability details, run artifacts or credentials in public issues.

Send affected version/platform, a minimal synthetic reproduction, expected versus
actual behavior, impact and mitigation through the approved private channel.
Remove credentials and private recordings. Response times and supported release
windows remain owner decisions; no SLA is promised by this candidate.

Local Studio is loopback and read-only. Its session URL is a credential. Reports
are portable documents with no login, revocation or expiration. The built-in Chromium stage masks form controls, configured elements, iframe
rectangles and registered secret text before persisting or transmitting
screenshots. Set target `sensitiveSelectors` for application-specific regions.
Verified screenshots cover registered credentials in supported DOM regions. Scalar cookies, credential-named fields, JWTs, bearer tokens and strings matching the documented hex or base64url shapes qualify under the stage registration rules. Unobserved login origins, sessionStorage and IndexedDB can contain unregistered credentials. Use `sensitiveSelectors` for readable secrets stored under ordinary names.
When coverage is uncertain, screenshots retain actual page pixels with best-effort masking.
Review these and legacy captures before sharing or sending them to an external model.
Canvas, images, video and unregistered ordinary text can contain credentials.
See the [stage screenshot policy](packages/qa-stage/README.md#screenshot-privacy)
for coverage, fallbacks and rrweb behavior.
Keep artifacts private until reviewed. TypeScript/program flows execute code;
review them before running. Linux seccomp and Node permissions are defense in
depth, not a hostile-code service boundary. Optional remote services require
consumer-owned identity, least privilege, TLS, retention and cost controls.

Discord heal notifications attach only individually verified captures. For
unverified or legacy captures, the notification directs operators to the
local report. See the [screenshot coverage limits](packages/qa-stage/README.md)
before sharing captures of fragmented text, motion or CSS-generated content.
