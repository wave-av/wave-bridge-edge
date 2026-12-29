# SRT bridge — libsrt + Go adapter that bridges SRT UDP ↔ MoQ tracks.
# Pinned base image; multi-stage to keep final image small.

FROM golang:1.27-bookworm AS builder
RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential cmake libssl-dev pkg-config tcl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /build
# Vendor libsrt v1.5.7. Pin the commit the tag resolves to, so a moved tag cannot change the image.
ARG LIBSRT_COMMIT=899348d8318eb9a3c5a5b6ec43c4a1114288773a
WORKDIR /build/srt
RUN git init -q . \
    && git remote add origin https://github.com/Haivision/srt.git \
    && git fetch --depth=1 origin "$LIBSRT_COMMIT" \
    && git checkout -q FETCH_HEAD
RUN ./configure --prefix=/usr/local && make -j$(nproc) && make install
WORKDIR /build/bridge
COPY adapter/ ./
RUN go build -trimpath -ldflags="-s -w" -o /usr/local/bin/wave-srt-bridge ./cmd/bridge

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates libssl3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /usr/local/lib/libsrt* /usr/local/lib/
COPY --from=builder /usr/local/bin/wave-srt-bridge /usr/local/bin/
RUN ldconfig
RUN useradd --uid 10001 --user-group --no-create-home --shell /usr/sbin/nologin wave
# SRT UDP default 9000-9100 + bridge HTTP control 8080
EXPOSE 9000-9100/udp 8080/tcp
USER wave
ENTRYPOINT ["/usr/local/bin/wave-srt-bridge"]
