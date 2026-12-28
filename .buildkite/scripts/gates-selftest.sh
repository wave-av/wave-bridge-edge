#!/usr/bin/env bash
# Plants one fault per case in a temporary Git repository and checks that the gate reports it.
# Run: bash .buildkite/scripts/gates-selftest.sh   (needs git, python3 with PyYAML)
set -uo pipefail
gates="$(cd "$(dirname "$0")/../gates" && pwd)"
tmp="$(mktemp -d)" || exit 1
trap 'chmod -R u+rwX "$tmp"; rm -rf -- "$tmp"' EXIT
failed=0 n=0
# try <pass|fail> <text expected in the output> <gate> <label>: runs the gate in the current folder.
try() {
  local out rc=0 got
  out="$(MAX=800 bash -e "$gates/$3" 2>&1)" || rc=$?
  if [ "$rc" = 0 ]; then got=pass; else got=fail; fi
  n=$((n + 1))
  case "$got:$out" in
    "$1:"*"$2"*) echo "ok   $4" ;;
    *) echo "BAD  $4 (gate: $got) $out"; failed=1 ;;
  esac
}
repo() { rm -rf -- "$tmp/r"; mkdir -p "$tmp/r"; cd "$tmp/r" || exit 1; git init -q .; }
mkdir -p "$tmp/bin"

secret=checks.checks.02-secret-scan-fail-closed-allowlist-aware.gate
fake="ghp""_$(printf 'a%.0s' $(seq 36))"
repo; echo 'hello' > a.txt; try pass 'clean' $secret 'secret scan: clean tree'
echo "x = $fake" > a.txt; try fail './a.txt:1' $secret 'secret scan: secret found'
out="$(bash -e "$gates/$secret" 2>&1)"
case "$out" in *"$fake"*) echo 'BAD  secret scan: the secret is printed'; failed=1 ;; *) echo 'ok   secret scan: the secret is not printed' ;; esac
n=$((n + 1))
echo "x = $fake # pragma: allowlist secret" > a.txt; try pass 'clean' $secret 'secret scan: allowed line'
rm a.txt; echo "x = $fake" > a:b:c.txt; try fail './a:b:c.txt:1' $secret 'secret scan: colons in the file name'
printf '\351 %s\n' "$fake" > a:b:c.txt; try fail './a:b:c.txt:1' $secret 'secret scan: a file with a broken character'
mkdir .github; printf '\nother.txt\n' > .github/.secret-allowlist; try fail 'a:b:c.txt:1' $secret 'secret scan: a blank allowlist line allows nothing'
printf '\na:b:c.txt\n' > .github/.secret-allowlist; try pass 'clean' $secret 'secret scan: allowlisted file'
rm -r .github
real="$(command -v grep)"
# shellcheck disable=SC2016   # the stub expands these when it runs
printf '#!/bin/sh\ncase "$1" in -v) exit 2 ;; esac\nexec "%s" "$@"\n' "$real" > "$tmp/bin/grep"; chmod +x "$tmp/bin/grep"
PATH="$tmp/bin:$PATH" try fail 'could not filter' $secret 'secret scan: filter error'
printf '#!/bin/sh\necho "grep: x: Permission denied" >&2\nexit 2\n' > "$tmp/bin/grep"; chmod +x "$tmp/bin/grep"
out="$(PATH="$tmp/bin:$PATH" bash -e "$gates/$secret" 2>&1)" && rc=0 || rc=$?
rm "$tmp/bin/grep"; n=$((n + 1))
if [ "$rc" != 0 ] && printf '%s' "$out" | grep -q 'could not read'; then echo 'ok   secret scan: read error'; else echo "BAD  secret scan: read error passed"; failed=1; fi

size=checks.checks.03-file-size-gate.gate
repo; seq 800 > a.js; git add a.js; try pass 'passed' $size 'file size: 800 lines'
printf '%s' "$(seq 801)" > a.js; try fail '801 lines' $size 'file size: 801 lines, no last line break'
repo; echo x > a=1.js; seq 801 > z.js; git add .; try fail 'z.js has 801 lines' $size 'file size: a file name with ='
repo; echo x > é.js; seq 801 > z.d.ts; git add .; try pass 'passed' $size 'file size: accented name, and a type file'
rm -rf .git; try fail 'not a git repository' $size 'file size: git fails'

skill=checks.skill-validate.04-skill-frontmatter-gate.gate
repo; try pass 'no-op' $skill 'skill: none in the repository'
mkdir s; printf -- '---\nname: s\ndescription: d\n---\nbody\n' > s/SKILL.md; git add s; try pass '0 errors' $skill 'skill: valid'
printf -- '---\nname: s\n"name": s\ndescription: d\n---\n' > s/SKILL.md; try fail 'duplicate' $skill 'skill: quoted duplicate key'
printf -- '---\nname: s\ndescription: d\n---junk\n' > s/SKILL.md; try fail 'no frontmatter' $skill 'skill: text after the closing line'
repo; mkdir é; printf -- '---\nname: é\ndescription: d\n---\n' > é/SKILL.md; git add .; try pass 'validated 1 skills' $skill 'skill: accented folder'
rm -rf .git; try fail 'ls-files' $skill 'skill: git fails'

url=checks.verify-routes.02-url-convention-gate.gate
repo; echo 'pattern = "srt.wave.online/*"' > wrangler.toml; git add .; try pass 'passed' $url 'URL: allowed'
echo 'pattern = "*.srt-edge.wave.online/*"' > wrangler.toml; try fail 'banned -edge' $url 'URL: wildcard'
echo 'pattern = "SRT-Edge.Wave.Online/*"' > wrangler.toml; try fail 'banned -edge' $url 'URL: capitals'
rm wrangler.toml; ln -s missing wrangler.toml; try fail 'could not read' $url 'URL: unreadable file'
rm wrangler.toml; echo 'pattern = "srt-edge.wave.online/*"' > wrangler.toml
printf '#!/bin/sh\nexit 2\n' > "$tmp/bin/tr"; chmod +x "$tmp/bin/tr"
PATH="$tmp/bin:$PATH" try fail 'could not list' $url 'URL: a tool in the pipe fails'
rm "$tmp/bin/tr"
repo; mkdir ./-é; echo 'pattern = "srt-edge.wave.online/*"' > ./-é/wrangler.toml; git add .; try fail 'banned -edge' $url 'URL: leading dash and accent'
rm -rf .git; try fail 'not a git repository' $url 'URL: git fails'

for cell in ffmpeg ndi omt srt; do
  gate="go-lint.go-lint.$cell.03-gofmt.gate"; repo
  for want in 'pass::exit 0' 'fail:gofmt needed:echo a.go' 'fail:syntax error:echo "syntax error" >&2; exit 2'; do
    IFS=: read -r result text body <<< "$want"
    printf '#!/bin/sh\n%s\n' "$body" > "$tmp/bin/gofmt"; chmod +x "$tmp/bin/gofmt"
    PATH="$tmp/bin:$PATH" try "$result" "$text" "$gate" "gofmt $cell: $body"
  done
done
echo "$n checks, $([ "$failed" = 0 ] && echo 'all as expected' || echo 'some are BAD')"
exit "$failed"
