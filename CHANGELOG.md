# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- SRT egress uses 1,000 ms latency when `destUrl` sets none. SRT can then resend
  more lost packets in time. Before, the receiver's own setting decided, 120 ms by default.
  A receiver on that default shows the picture 880 ms later, and one set lower waits longer.

### Security

- `/bridge` needs a WAVE API key. Send `Authorization: Bearer <key>` with scope `moq:read` for GET or
  `moq:write` for other methods. The WAVE API gateway checks the key, and a refused call starts no
  container job. Before, anyone could start one (#148). Callers without a key now get 401.
- `/srt`, `/ndi`, `/omt`, `/playout` and `/egress` have the same key check, each with its own scope, for
  when they are switched on. Today they still answer 501. The key is not passed to a container.
- One organization can call the routes that start a container 10 times a minute per Cloudflare location.
  More gets 429. The number is in `wrangler.toml`.
- `/bridge?n=` with a value that is not a number runs 100 objects. Before, that job never ended.
- The MoQ, MoQ encoder and SRT egress containers use Node.js 24.24.0, pinned by checksum. Before,
  they used the newest 24 release at build time, so an old build can lack the fix for
  CVE-2026-111497 (Node.js 24.22.1 or newer has it).
- The NDI, SRT, OMT and FFmpeg containers no longer run as root. The NDI container keeps its
  library in `/opt/ndi` and now has the `curl` that its start script calls. To write to a folder
  mounted into the FFmpeg container, pass `--user`.
- The MoQ encoder container uses ws 8.23.4 (was 8.21.1), which fixes a memory exhaustion
  flaw in the WebSocket server. Development tools get fixed versions of vite, undici, ws,
  sharp, postcss, source-map-js and vitest. The deployed worker is unchanged.
- wrangler 4.177.0, esbuild 0.28.2 and zod 4.6.6 fix the last known weaknesses in the
  development tools. The Worker tests use @cloudflare/vitest-plugin 1.13.2, the renamed
  successor of @cloudflare/vitest-pool-workers. `wrangler dev` and the tests no longer build the
  container images. `npx wrangler dev --enable-containers` still does.
- The four Go adapters need Go 1.26.11 or newer, for its security fixes.
- `/soak?out=` in the MoQ container takes a plain file name and writes only to `wave-soak` in
  the temporary folder. Before, it wrote to any path. The public worker never calls `/soak`.
  `SOAK_OUT`, which the operator sets, still takes any path.
- A malformed address, such as `GET //`, no longer ends the MoQ container's server. It answers 400.

### Fixed

- The MoQ encoder container no longer stops on a malformed request. An invalid address
  (`//`) ended the process before the secret was checked. After that check, broken
  percent-encoding, a `null` body and a client that left mid-body also ended it.

- One broken stream in the MoQ encoder container no longer ends the others. An error in
  its ffmpeg, publisher or audio socket ended the whole server. Now only that stream stops,
  the reason is logged, and a new frame can start it again after two seconds. A client that
  leaves while its publisher is starting no longer leaves that publisher running. A stream
  whose encoder stops reading keeps about 8 MB of media waiting at most, and one participant's audio no longer
  sends stray control packets into another's.

- `/bridge` works with the live MoQ relay again. The relay speaks MoQ draft 20, and the bridge's client
  still spoke draft 18, so every round trip ended with 502. The MoQ encoder container uses the
  same client and gets the same fix.

- SRT egress sends recordings in real time. Before, it sent as fast as it could and
  answered 200 while the receiver lost most frames. A patch to ffmpeg makes it wait
  until the receiver has acknowledged the last packets (5 seconds unless `linger` is set),
  and the push fails if that does not happen. `packets_dropped` counts packets that the
  sender gave up on. A source that breaks off midway now fails the push. Failed pushes
  return a fixed reason instead of ffmpeg's text, and closing the request stops the push.

- SRT egress no longer fails a push because its very last packet was lost once. libsrt does not
  resend that one by itself, so ffmpeg now sends empty MPEG-TS packets after it while it waits
  for the receiver's acknowledgement. A push that fails because the end was not confirmed now
  ends after `linger` seconds. Before, it took about twice as long. If part of the
  end had to be resent, the push stays open longer, so that the receiver can still play it. `linger` may now be at most 25 (was 60).

- SRT images now build libsrt 1.5.7 (was 1.5.5), which includes the fix for
  CVE-2026-55869. The ingress image also installs `tcl`, without which its
  build failed at `./configure`. (#236)

- `pr-agent` lane: fork-triggered `/` commands are now refused, and the AI
  call's budget fits inside its step. Three defects, one of them only visible
  once the first was fixed.

  The job-level `if:` refused forks on the `pull_request` arm and could not on
  `issue_comment` — fork status is absent from that payload, so there was never
  an expression to write. A `fork gate` step now asks the pulls endpoint and
  fails closed: only a literal `false` proceeds, so a 404, a rate limit or a
  deleted fork all skip. The lane runs no `actions/checkout`, so fork code was
  never executed and no exfiltration path existed; what this closes is the
  comment claiming forks were already skipped, which was true of one arm only.

  `CONFIG__AI_TIMEOUT` was 600s inside a 360s step, so the runner killed the
  step before pr-agent could reach its own timeout or fall back to a secondary
  model. Now 300s.

  Fixing the first exposed a third: `stamp attempt 2 end` runs under
  `if: always()`, so when attempt 2 never ran the verdict subtracted from zero
  and reported a 1787580408-second attempt as a confident TIMED OUT.

  Contributors on forks are affected: a maintainer's `/review` on a fork PR is
  now declined with a warning rather than silently running.
  (wave-av/wave-foundation-public#73)

### Added
- **SRT egress transport ACTIVATED** (#53) — `containers/srt/egress` is now a REAL sender: the `Dockerfile`
  builds `ffmpeg --enable-libsrt` + libsrt v1.5.5, and `server.mjs` opens an outbound `srt://` caller session
  (`ffmpeg -i <objectUrl> -c copy -f mpegts srt://…?mode=caller`), returning a real receipt
  `{ ok, bytes_sent, ffmpeg_exit }` and fail-closing to an honest 501 if the sender binary is absent. Both
  URLs are SSRF-guarded before reaching an ffmpeg sink (`srt://`/`https://` + non-loopback only). The
  `SRT_BRIDGE` `[[containers]]` binding is now UNCOMMENTED in `wrangler.toml`. SAFETY: `/srt` still returns
  the honest `501 SRT_BRIDGE_NOT_ACTIVATED` until `BRIDGE_FORWARD_ENABLED="true"` (the binding alone does not
  arm — `srtActivated` requires both), so this change is inert until the operator flips the flag.
- **Path-scoped `routes` in `wrangler.toml`** so the worker attaches to `bridge.wave.online/{srt,ndi,omt,
  playout,bridge,health}*` directly. Previously the worker had NO route and was invoked only via the
  gateway service-binding, so `curl bridge.wave.online/srt` fell through to the Core-Origin Next.js app's
  404 — the egress honest-501 was not independently reachable for a receipt. The routes are PATH-SCOPED
  (Worker Routes with `zone_name`, not `custom_domain`) so the Core-Origin apex `/` is untouched. Adding
  a route fabricates no transport — every protocol path still returns its honest typed 501 until armed (#73).
- **SRT egress container scaffold** (`containers/srt/egress/{server.mjs,Dockerfile}`) — the MoQ/file → SRT
  CALLER push-out direction (reverse of the existing SRT ingress adapter), mirroring the `containers/moq`
  hosted-container pattern. Honest-501 control plane (`SRT_EGRESS_NOT_IMPLEMENTED`); the real ffmpeg+libsrt
  sender is added at arm time. The `SRT_BRIDGE` `[[containers]]` binding (now the live-MoQ `class_name`
  schema: `SrtContainer` + durable-object binding + migration) stays **COMMENTED/inert** (#73).
- **`docs/runbook-srt-egress-arm.md`** — the exact ◆-marked steps to arm RECORDED → SRT egress later
  (build+push the egress image, enable CF Containers, uncomment the binding, flip `BRIDGE_FORWARD_ENABLED`,
  drive a stored R2 recording → outbound pull → ffmpeg → srt, prove with `ffplay srt://…` first-frame) (#73).
- `/srt` route with a typed, honest `501 SRT_BRIDGE_NOT_ACTIVATED` response (`status: not_activated`,
  `metered: false`, `live: false`, accurate `Retry-After`, canonical `srt:read`/`srt:write` scope, and
  an explicit operator-blocker list). Gateway-forward SHAPE is wired behind a default-off
  `BRIDGE_FORWARD_ENABLED` flag + `SRT_BRIDGE` container binding; it fail-closes to the 501 until BOTH
  the container image is pushed AND CF Containers is enabled, so it never fabricates transport (#286).
- Workers-pool vitest suite (`test/srt.spec.ts`) + `tsconfig.json` + `typecheck`/`test`/`deploy:dry`
  scripts.

### Changed
- `capabilities.json`: stopped claiming `metered: true` / live endpoints while every route returns 501.
  Each protocol now reports `status: not_activated`, `metered: false`, `live: false` and its canonical
  read/write scopes. This closes a vaporware/security gap (advertised-metered but not live).
