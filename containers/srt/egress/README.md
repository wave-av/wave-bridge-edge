# containers/srt/egress — the WAVE Bridge SRT egress sender, hosted

The SRT strand of the WAVE Bridge that **genuinely runs in the cloud**. A CF Container that, on request,
PULLs a finalized recording (short-lived signed R2 GET, outbound) and pushes it to a customer's SRT
listener as MPEG-TS over an **outbound `srt://` caller** session. Fronted by `wave-bridge-edge` at `/srt`.

## Why egress is hostable (and SRT ingress is not)

CF Containers have **no public UDP ingress** — they are Worker-fronted and reach the network only via
*outbound* connections (see `containers/moq/README.md`). A public `srt://` *listener* (ingress) therefore
cannot run here — that's why `containers/srt/adapter` (the SRT↔MoQ ingress Go adapter) stays a scaffold and
can never be the hosted activation path. **Egress is the reverse and favorable direction:** an SRT *caller*
dials OUT to the customer's listener, which works perfectly from inside a container — exactly like the live
MoQ strand's outbound WebSocket.

## What runs

- **`server.mjs`** — HTTP control plane (port 8080), no npm deps. `GET /health` → liveness +
  `stage:"armed"` once the ffmpeg sender is present. A `POST` (the Worker forwards `/srt` here verbatim)
  carrying `{ objectUrl, destUrl, target:"srt", org, sessionId }` spawns:
  ```
  ffmpeg -re -i <objectUrl> -c copy -f mpegts "srt://<host>:<port>?mode=caller&latency=1000000&linger=5"
  ```
  and returns a real receipt `{ ok, bytes_sent, packets_dropped, ffmpeg_exit }`. The status is 200 when ffmpeg
  exits 0 and the source was read to its end, otherwise 502.
  **No fabrication:** if the ffmpeg binary is missing it fail-closes to an honest `501`.
  - The push runs in real time, so the request stays open for as long as the recording lasts.
  - `linger=5` is added unless `destUrl` sets its own.
  - `latency=1000000` (1,000 ms, ffmpeg reads microseconds) is added unless `destUrl` sets `latency`, `tsbpddelay`
    or `peerlatency`. SRT uses the higher of the two sides' values, so a receiver can ask for more.
  - `linger` may be set once, from 0 to 25 seconds.
  - After the last packet, the push waits up to `linger` seconds until the receiver has acknowledged the end, or
    answers 502. It then normally waits for the receiver's latency (at most 30 s) plus the time the connection took,
    because a receiver that was reached late plays everything later. With `linger=0` the end is not checked.
  - Some receivers, ffmpeg among them, stop listening as soon as they accept a sender. If their one answer is lost,
    nobody answers the repeated request and the push fails to connect. At 5% loss that was 17 of 400 connections,
    and 0 of 400 with a receiver that keeps listening. The sender cannot repair this, so the push must be repeated.
  - During that wait, ffmpeg sends an empty MPEG-TS packet every 100 ms, because receivers normally report a lost
    packet only when a later one arrives. They ignore the empty ones.
  - If something had to be resent at the end, or the acknowledgement takes about as long as the latency, the receiver
    may play the last packet only when the empty ones are due. The push then stays open for the latency plus
    `linger` and about 1.5 s, and fails if the receiver leaves before that. This also happens whenever the latency
    is shorter than the round trip. If the latency and the time the connection took add up to more than about 58 s,
    the push can then reach the stall limit below. It answers 502, although the whole recording may have arrived.
  - If the receiver or the network stalls for more than about a second, packets can be lost and the push goes on.
    `packets_dropped` counts the ones the sender gave up on, or is `null` if that is unknown. Packets that the
    receiver discards are not counted.
  - If the source breaks off midway, the part that was read is still sent and the answer is 502.
  - Closing the request stops the push.
  - A failed push returns a fixed reason, never ffmpeg's own text, which can contain secrets.
  - A gap of more than about a minute in the recording's timestamps ends the push.
  - A push with no new bytes for 60 s plus the linger time stops (`SRT_STALL_TIMEOUT_MS`), as does one longer than 6 h
    (`SRT_PUSH_TIMEOUT_MS`).
- **`smoke.sh`** — pushes test clips through the built image and counts the received frames and audio packets.
- **`ffmpeg-srt-close.patch`** — makes ffmpeg send the end of a stream before it closes the SRT socket.
- **ffmpeg** (built `--enable-libsrt`) + **libsrt v1.5.7** — the real wire sender. `-c copy` remuxes
  H.264/AAC recordings straight into MPEG-TS; libx264 is available for the transcode fallback.

## Security

Both URLs are UNTRUSTED and become ffmpeg I/O sinks (`validate-untrusted-input-before-sink`,
`ssrf-guard-before-user-supplied-url-fetch`): `destUrl` must be `srt://` to a real non-loopback host,
`objectUrl` must be `https://` to a real non-loopback host — loopback / link-local / unspecified hosts are
rejected before ffmpeg is spawned. No R2 credentials live in the container (single-writer A-DO invariant):
only the short-lived signed `objectUrl` it is handed per request.

## Flow

```
gateway ─▶ wave-bridge-edge Worker ──.fetch()──▶ [CF Container: server.mjs]
  /srt (descriptor body)                               │ spawns ffmpeg (libsrt caller)
                                                        ├── outbound HTTPS GET objectUrl (R2)
                                                        ▼  srt:// caller push (outbound, real)
                                                 customer SRT listener
```

## Activation

`/srt` stays an honest `501 SRT_BRIDGE_NOT_ACTIVATED` until BOTH: the `SRT_BRIDGE` binding is provisioned
(now uncommented in `wrangler.toml`) AND `BRIDGE_FORWARD_ENABLED="true"`. See
`docs/runbook-srt-egress-arm.md` for the exact ◆-gated arm sequence and the on-wire `ffplay` receipt.
