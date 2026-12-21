# Security

Use [GitHub Private Vulnerability Reporting](https://github.com/Corvo-hq/open-qa/security/advisories/new) (preferred), or email support@corvoai.io.
Maintainers must verify that both channels work before public release. Do not
post vulnerability details, run artifacts or credentials in public issues.

Send affected version/platform, a minimal synthetic reproduction, expected versus
actual behavior, impact and mitigation through the approved private channel.
Remove credentials and private recordings. Response times and supported release
windows remain owner decisions; no SLA is promised by this candidate.

Local Studio is loopback and read-only. Its session URL is a credential. Reports
are portable documents with no login, revocation or expiration. Registered-secret
masking cannot guarantee removal of unknown secrets, ordinary text or pixels.
Studio replay labels mask typed text they cannot verify, but its before and after
action screenshots are stored PNGs without pixel masking.
Keep artifacts private until reviewed. TypeScript/program flows execute code;
review them before running. Linux seccomp and Node permissions are defense in
depth, not a hostile-code service boundary. Optional remote services require
consumer-owned identity, least privilege, TLS, retention and cost controls.
