# NDI bridge — Vizrt NDI 6 SDK + Go adapter that bridges NDI ↔ MoQ tracks.
#
# Target: NDI SDK 6.3.2 (current as of 2026-04-13). NDI 6 adds:
#   • 10+ bit HDR support
#   • WAN connectivity via NDI Discovery Server (changes our topology — see below)
#
# Topology note (NDI 6 WAN): NDI Discovery Server runs standalone on Linux,
# enabling NDI streams to traverse the public internet without LAN-local mDNS.
# This means we have TWO paths for NDI sources:
#   (a) Local Agent (host-mode wave-agent, lowest latency) — sources discovered on LAN
#   (b) Discovery Server (this container, slightly higher latency) — sources reach WAN
# Both layer into the same gateway scope/auth/x402 settle path.
#
# ⚠️ LICENSE GATE: NDI SDK redistribution for server-side container use is gated
# on Vizrt commercial-license clearance (wave-foundation task #142). This
# Dockerfile builds the ADAPTER ONLY — NDI Library binary is fetched at runtime
# from a Vizrt-authorized URL via NDI_SDK_URL once licensing closes.
#
# Until then this image health-passes but emits NotImplemented on protocol paths.
#
# This is the fleet-wide rule, not a local choice: the NDI runtime is operator-installed or fetched at
# run time from a Vizrt-authorized source, NEVER committed and NEVER baked into an image. Headers may be
# vendored under the SDK's MIT grant (SDK docs §4.1); the runtime may not. Written out in
# wave-av/wave-ndi-edge → containers/ndi/LICENSING.md; reference implementation in wave-av/wave-ndi.
# NDI® is a registered trademark of Vizrt NDI AB — https://ndi.video

FROM golang:1.26-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential pkg-config ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build/bridge
COPY adapter/ ./
RUN go build -trimpath -ldflags="-s -w" -o /usr/local/bin/wave-ndi-bridge ./cmd/bridge

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates curl libavahi-client3 libavahi-common3 \
    && rm -rf /var/lib/apt/lists/*
# NDI Library binary fetched at runtime (license-clearance pending).
# When NDI_SDK_URL + NDI_SDK_SHA256 env vars are set, entry script downloads + verifies.
# It goes to /opt/ndi, which belongs to the container's user.
RUN useradd --system --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin wave \
    && install -d -o wave -g wave -m 0755 /opt/ndi
ENV LD_LIBRARY_PATH=/opt/ndi
COPY --from=builder /usr/local/bin/wave-ndi-bridge /usr/local/bin/
COPY entrypoint.sh /usr/local/bin/
RUN chmod +x /usr/local/bin/entrypoint.sh
# NDI traffic uses mDNS (UDP 5353) for discovery + arbitrary high ports for streams.
# In production these get bridged via the Local Agent (host-mode wave-agent).
EXPOSE 5353/udp 8080/tcp
USER wave
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
CMD ["/usr/local/bin/wave-ndi-bridge"]
