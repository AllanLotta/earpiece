# Security

## Model

Earpiece runs entirely on your Mac. The server binds both of its ports to
`127.0.0.1` only:

- **4517, ingest (TCP, JSONL):** the capture app streams transcripts here.
  An HTTP request sent to it (what a web page could try with `fetch`) is
  refused, and malformed lines are skipped without taking the server down.
- **4518, panel and HTTP API:** accepts only requests whose `Host` is
  `127.0.0.1:<port>` or `localhost:<port>` (defeats DNS rebinding), refuses
  any request from another origin (`Origin`, `Sec-Fetch-Site`), takes POST
  bodies only as `application/json` (so a web page cannot send a "simple"
  cross-site request without a CORS preflight, which is never approved), and
  sends no CORS headers. The panel is served with a strict
  Content-Security-Policy and loads nothing from the network.
- `/api/replay` reads only `.jsonl` files; static files are served only from
  `server/public/`.
- The AI workers are Claude Code processes started with an allowlisted
  environment: no `ANTHROPIC_*` variables, so a stray API key never switches
  billing, and a worker that reports an API key source is killed. Only the
  deep lane has tools, read-only ones (`Read`, `Grep`, `Glob`), scoped to the
  notes folder with a Claude Code permission rule (`Read(//<notes>/**)` in
  `dontAsk` mode: reads anywhere else are denied, not prompted) and run from
  inside that folder. Without a notes folder there are no tools at all.
- The voice bank and your config are written with mode 600 in a 700 folder.

The server refuses to start with any other `host` than `127.0.0.1`. The
ingest port has no authentication, so binding it to another interface would
let anyone on that network write into your transcript.

Any local process running as your user can still talk to the loopback ports;
Earpiece does not defend against software you already run.

`test/security.sh` probes all of the above (DNS rebinding, cross-site POSTs,
CORS, path traversal, oversized input, garbage and HTTP on the ingest port)
against a throwaway server.

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability
reporting on this repository (Security tab, "Report a vulnerability") with:

- what an attacker can do and from where (a web page, the local network,
  another local user, a crafted file),
- steps to reproduce, ideally against a server started by
  `test/security.sh` or `earpiece demo`,
- the Earpiece version (`earpiece version`) and macOS version.

You should get a first answer within a week. Fixes are released as a new
version and credited in the changelog unless you prefer otherwise.

## Supported versions

Only the latest release gets security fixes.
