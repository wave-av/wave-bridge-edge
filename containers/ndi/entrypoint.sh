#!/bin/sh
# NDI bridge entrypoint — verifies NDI Library presence (downloads if license URL set).
set -e

matches() { [ "$(sha256sum "$1" | cut -d' ' -f1)" = "$NDI_SDK_SHA256" ]; }

if [ -z "$NDI_SDK_URL" ]; then
    echo "wave-ndi-bridge: NDI_SDK_URL unset — running in adapter-only mode (no protocol path)"
else
    : "${NDI_SDK_SHA256:?NDI_SDK_URL set but NDI_SDK_SHA256 missing}"
    DIR=/opt/ndi
    DEST=$DIR/libndi.so
    # Checked on every start: the running user owns the folder, so the file may have changed.
    if [ ! -f "$DEST" ] || ! matches "$DEST"; then
        echo "wave-ndi-bridge: fetching NDI Library from $NDI_SDK_URL"
        # Each start has its own file, so two starts cannot write into each other's download.
        TMP=$(mktemp "$DIR/.download.XXXXXX")
        trap 'rm -f "$TMP"' EXIT
        curl -fsSL -o "$TMP" "$NDI_SDK_URL"
        if ! matches "$TMP"; then
            echo "wave-ndi-bridge: SHA256 mismatch (expected=$NDI_SDK_SHA256)" >&2
            exit 1
        fi
        chmod 0644 "$TMP"
        mv "$TMP" "$DEST"
    fi
    /sbin/ldconfig -n "$DIR" # links the library's own versioned name, such as libndi.so.6
fi

exec "$@"
