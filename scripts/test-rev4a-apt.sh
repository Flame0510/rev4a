#!/usr/bin/env bash
# test-rev4a-apt.sh — tests the apt recorder and restore in the base image
#
# Drives agent-templates/base-image/rev4a-apt with a fake apt-get and a fake
# dpkg-query in a temp dir, then exercises restore planning and installs with fake
# apt-get, apt-cache and dpkg. The harness runs under bash 3.2.
#
# Run it with:
#
#   bash scripts/test-rev4a-apt.sh
#
# It prints one line per case and exits non-zero if any case fails.
set -u

HERE=$(cd "$(dirname "$0")" && pwd)
SRC="$HERE/../agent-templates/base-image"
TMP=$(mktemp -d "${TMPDIR:-/tmp}/rev4a-apt-test.XXXXXX")
trap 'rm -rf "$TMP"' EXIT

PASS=0
FAIL=0
ok() { PASS=$((PASS + 1)); echo "ok   - $1"; }
bad() { FAIL=$((FAIL + 1)); echo "FAIL - $1"; [ -z "${2:-}" ] || echo "       $2"; }
check() { # check <description> <expected> <actual>
  if [ "$2" = "$3" ]; then ok "$1"; else bad "$1" "expected [$2] got [$3]"; fi
}

# The recorder is named apt-get / apt through symlinks, as in the image.
BIN="$TMP/bin"
mkdir -p "$BIN"
ln -s "$SRC/rev4a-apt" "$BIN/apt-get"
ln -s "$SRC/rev4a-apt" "$BIN/apt"

# Fake apt-get: succeeds unless FAKE_APT_RC is set; prints its arguments. A successful
# install registers each package in the fake dpkg database (a bare name as 9.9) when
# FAKE_APT_REGISTER is set (restore cases that check dpkg after installing).
cat > "$TMP/fake-apt" <<'FAKE'
#!/bin/bash
echo "fake apt: $*"
rc=${FAKE_APT_RC:-0}
if [ "$rc" = 0 ] && [ -n "${FAKE_APT_REGISTER:-}" ] && [ -n "${FAKE_DPKG_DB:-}" ]; then
  seen=0
  for a in "$@"; do
    if [ "$a" = install ]; then seen=1; continue; fi
    [ $seen -eq 1 ] || continue
    case "$a" in -*) continue ;; *=*) echo "${a%%=*}|${a#*=}" >> "$FAKE_DPKG_DB" ;; *) echo "$a|9.9" >> "$FAKE_DPKG_DB" ;; esac
  done
fi
exit "$rc"
FAKE
# Fake dpkg-query: "name|version[|status]" lines of $FAKE_DPKG_DB; status defaults to "ii ".
cat > "$TMP/fake-dpkg-query" <<'FAKE'
#!/bin/bash
name=${*: -1}
line=$(grep -F "${name}|" "$FAKE_DPKG_DB" 2>/dev/null | head -n 1)
[ -n "$line" ] || exit 1
rest=${line#*|}; st="ii "
case "$rest" in *"|"*) st=${rest#*|}; rest=${rest%%|*} ;; esac
printf "%s|%s\n" "$st" "$rest"
FAKE
cat > "$TMP/fake-dpkg" <<'FAKE'
#!/bin/bash
case "$1" in
  --audit) [ -f "${FAKE_BROKEN:-}" ] && echo "half-configured: foo" ;;
  --configure) echo "$*" > "$FAKE_BROKEN.log"; rm -f "$FAKE_BROKEN" ;;
  --compare-versions)
    [ "$#" -eq 4 ] && [ "$3" = ge ] || exit 2
    [ "$(printf '%s\n' "$2" "$4" | LC_ALL=C sort -V | tail -n 1)" = "$2" ]
    exit $? ;;
esac
exit 0
FAKE
chmod +x "$TMP/fake-apt" "$TMP/fake-dpkg-query" "$TMP/fake-dpkg"

export FAKE_DPKG_DB="$TMP/dpkg.db"
export REV4A_APT_REAL="$TMP/fake-apt"
export REV4A_DPKG_QUERY="$TMP/fake-dpkg-query"
export REV4A_REAL_APT_GET="$TMP/fake-apt"
export REV4A_REAL_DPKG="$TMP/fake-dpkg"
export REV4A_STATE_DIR="$TMP/state"
export REV4A_APT_BASELINE="$TMP/baseline"
export REV4A_FS_ROOT="$TMP/root"

# The "image": one source and one key that belong to it.
mkdir -p "$TMP/root/etc/apt/sources.list.d" "$TMP/root/usr/share/keyrings" "$TMP/root/etc/apt/keyrings"
echo "deb gh" > "$TMP/root/etc/apt/sources.list.d/github-cli.list"
echo "ghkey" > "$TMP/root/usr/share/keyrings/githubcli-archive-keyring.gpg"
REV4A_FS_ROOT="$TMP/root" "$SRC/rev4a-apt" --list-config > "$TMP/baseline"
check "baseline lists the image files" "/etc/apt/sources.list.d/github-cli.list
/usr/share/keyrings/githubcli-archive-keyring.gpg" "$(cat "$TMP/baseline")"

LIST="$TMP/state/packages.txt"
list() { cat "$LIST" 2>/dev/null; }
reset() { rm -rf "$TMP/state"; unset FAKE_APT_RC; }

printf 'postgresql-client-17|17.2-1.pgdg120+1\nlibpq5|17.2-1.pgdg120+1\njq|1.6-2.1\nwget|1.21.3-1\n' > "$FAKE_DPKG_DB"

# --- install records the named packages with their version, not dependencies
reset
out=$("$BIN/apt-get" install -y postgresql-client-17 2>"$TMP/err"); rc=$?
check "install keeps the exit code" "0" "$rc"
check "install output is the real output" "fake apt: install -y postgresql-client-17" "$out"
check "install records name=version, not dependencies" "postgresql-client-17=17.2-1.pgdg120+1" "$(list)"

# --- several packages, version and release forms, options with values
reset
"$BIN/apt-get" -o Dpkg::Options::=--force-confold install -y -t bookworm jq=1.6-2.1 wget/bookworm >/dev/null 2>&1
check "pkg=ver and pkg/release forms" "jq=1.6-2.1
wget=1.21.3-1" "$(list)"

# --- apt works the same
reset
"$BIN/apt" install jq >/dev/null 2>&1
check "apt install is recorded" "jq=1.6-2.1" "$(list)"

# --- simulate and download-only are not recorded
reset
for flag in -s --simulate --dry-run --download-only -d -sy; do
  "$BIN/apt-get" install $flag jq >/dev/null 2>&1
  [ ! -f "$LIST" ] && ok "install $flag is not recorded" || bad "install $flag is not recorded" "$(list)"
  reset
done

# --- other subcommands are not recorded
reset
"$BIN/apt-get" update >/dev/null 2>&1
"$BIN/apt-get" upgrade -y >/dev/null 2>&1
[ ! -f "$LIST" ] && ok "update and upgrade are not recorded" || bad "update and upgrade are not recorded"

# --- failed install: not recorded, exit code kept
reset
FAKE_APT_RC=100 "$BIN/apt-get" install jq >/dev/null 2>&1; rc=$?
check "failed install keeps the exit code" "100" "$rc"
[ ! -f "$LIST" ] && ok "failed install is not recorded" || bad "failed install is not recorded" "$(list)"

# --- local .deb skipped with a note
reset
"$BIN/apt-get" install ./x.deb jq >/dev/null 2>"$TMP/err"
check "local .deb skipped, others recorded" "jq=1.6-2.1" "$(list)"
grep -q "local package file ./x.deb" "$TMP/err" && ok "local .deb produces a note" || bad "local .deb produces a note"

# --- remove and purge drop the entry
reset
"$BIN/apt-get" install jq wget >/dev/null 2>&1
"$BIN/apt-get" remove -y jq >/dev/null 2>&1
check "remove drops the entry" "wget=1.21.3-1" "$(list)"
"$BIN/apt-get" purge -y wget >/dev/null 2>&1
check "purge drops the entry" "" "$(list)"
reset
"$BIN/apt-get" install jq >/dev/null 2>&1
FAKE_APT_RC=100 "$BIN/apt-get" remove jq >/dev/null 2>&1
check "failed remove keeps the entry" "jq=1.6-2.1" "$(list)"
"$BIN/apt-get" remove -s jq >/dev/null 2>&1
check "simulated remove keeps the entry" "jq=1.6-2.1" "$(list)"

# --- reinstall of a newer version updates the entry, unique by name
reset
"$BIN/apt-get" install jq >/dev/null 2>&1
printf 'jq|1.7-1\n' > "$FAKE_DPKG_DB.new"; grep -v '^jq|' "$FAKE_DPKG_DB" >> "$FAKE_DPKG_DB.new"; mv "$FAKE_DPKG_DB.new" "$FAKE_DPKG_DB"
"$BIN/apt-get" install jq >/dev/null 2>&1
check "reinstall updates the version, one line per name" "jq=1.7-1" "$(list)"
printf 'postgresql-client-17|17.2-1.pgdg120+1\nlibpq5|17.2-1.pgdg120+1\njq|1.6-2.1\nwget|1.21.3-1\n' > "$FAKE_DPKG_DB"

# --- a name dpkg does not know (virtual or typo) is skipped with a note
reset
"$BIN/apt-get" install nosuch jq >/dev/null 2>"$TMP/err"
check "unknown name is not recorded" "jq=1.6-2.1" "$(list)"
grep -q "nosuch" "$TMP/err" && ok "unknown name produces a note" || bad "unknown name produces a note"

# --- new source + key copied, baseline files not; stale copies pruned
reset
echo "deb pgdg" > "$TMP/root/etc/apt/sources.list.d/pgdg.list"
echo "pgkey" > "$TMP/root/etc/apt/keyrings/pgdg.asc"
"$BIN/apt-get" install postgresql-client-17 >/dev/null 2>&1
S="$TMP/state/apt"
[ "$(cat "$S/etc/apt/sources.list.d/pgdg.list" 2>/dev/null)" = "deb pgdg" ] && ok "new source is copied under its path" || bad "new source is copied under its path"
[ "$(cat "$S/etc/apt/keyrings/pgdg.asc" 2>/dev/null)" = "pgkey" ] && ok "new key is copied under its path" || bad "new key is copied under its path"
[ ! -e "$S/etc/apt/sources.list.d/github-cli.list" ] && [ ! -e "$S/usr/share/keyrings/githubcli-archive-keyring.gpg" ] \
  && ok "baseline files are not copied" || bad "baseline files are not copied"
rm "$TMP/root/etc/apt/sources.list.d/pgdg.list"
"$BIN/apt-get" install jq >/dev/null 2>&1
[ ! -e "$S/etc/apt/sources.list.d/pgdg.list" ] && ok "a deleted source is dropped from the copy" || bad "a deleted source is dropped from the copy"
rm -f "$TMP/root/etc/apt/keyrings/pgdg.asc"

# --- a recording error keeps the exit code and prints one line
reset
mkdir -p "$TMP/blocked"; echo x > "$TMP/blocked/file"
out=$(REV4A_STATE_DIR="$TMP/blocked/file/state" "$BIN/apt-get" install jq 2>"$TMP/err"); rc=$?
check "recording error keeps the exit code" "0" "$rc"
check "recording error leaves the output alone" "fake apt: install jq" "$out"
n=$(grep -c '^\[rev4a-apt\] ' "$TMP/err")
[ "$n" -ge 1 ] && ok "recording error is reported as [rev4a-apt] on stderr" || bad "recording error is reported on stderr"
FAKE_APT_RC=7 REV4A_STATE_DIR="$TMP/blocked/file/state" "$BIN/apt-get" install jq >/dev/null 2>&1; rc=$?
check "a failing command with a recording error keeps its code" "7" "$rc"

# --- restore planning: which recorded packages are missing
reset
mkdir -p "$TMP/state"
printf 'jq=1.6-2.1\r\ngone=2.0\r\n# comment\n\n-evil=1\nBad Name=1\nnoversion\nspace=1 2\npostgresql-client-17=17.2-1.pgdg120+1\ng++=13.2\n' > "$LIST"
plan=$("$SRC/rev4a-packages-restore" --plan 2>"$TMP/err")
check "restore plans the missing packages only, sanitizing the list" "gone=2.0
g++=13.2" "$plan"
grep -q "ignored 4 invalid" "$TMP/err" && ok "restore logs one line for ignored lines" || bad "restore logs one line for ignored lines" "$(cat "$TMP/err")"
rm -f "$LIST"
check "restore plans nothing without a list" "" "$("$SRC/rev4a-packages-restore" --plan)"

# --- restore with nothing missing writes the status and does not need apt
reset
mkdir -p "$TMP/state"
printf 'jq=1.6-2.1\n' > "$LIST"
REV4A_REAL_APT_GET=/nonexistent "$SRC/rev4a-packages-restore" >/dev/null 2>&1; rc=$?
check "restore with nothing missing exits 0" "0" "$rc"
grep -q '"state": "nothing-to-do"' "$TMP/state/packages-status.json" && ok "status says nothing-to-do" || bad "status says nothing-to-do" "$(cat "$TMP/state/packages-status.json" 2>/dev/null)"

# --- restore puts saved files back, then installs the missing package
reset; : > "$FAKE_DPKG_DB"
mkdir -p "$TMP/state/apt/etc/apt/sources.list.d"
echo "deb pgdg" > "$TMP/state/apt/etc/apt/sources.list.d/pgdg.list"
printf 'gone=2.0\n' > "$LIST"
FAKE_APT_REGISTER=1 REV4A_REAL_APT_GET="$TMP/fake-apt" "$SRC/rev4a-packages-restore" >"$TMP/restore.log" 2>&1
[ "$(cat "$TMP/root/etc/apt/sources.list.d/pgdg.list" 2>/dev/null)" = "deb pgdg" ] && ok "restore puts the saved source back" || bad "restore puts the saved source back"
grep -q '"state": "ok"' "$TMP/state/packages-status.json" && grep -q '"restored": \["gone"\]' "$TMP/state/packages-status.json" \
  && ok "status lists the restored package" || bad "status lists the restored package" "$(cat "$TMP/state/packages-status.json" 2>/dev/null)"
rm -f "$TMP/root/etc/apt/sources.list.d/pgdg.list"

# --- recorder: keys named by a new source are saved and restored, never overwritten
reset
R="$TMP/root2"
rm -rf "$R"
mkdir -p "$R/etc/apt/sources.list.d" "$R/usr/share/postgresql-common/pgdg" "$R/opt/k" "$R/root" "$R/usr/share/keyrings"
echo "ghkey" > "$R/usr/share/keyrings/githubcli-archive-keyring.gpg"
echo "deb gh" > "$R/etc/apt/sources.list.d/github-cli.list"
echo "pgkey" > "$R/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc"
echo "k1" > "$R/opt/k/one.gpg"; echo "k2" > "$R/opt/k/two.gpg"; echo "k3" > "$R/opt/k/three.gpg"
echo "rootkey" > "$R/root/k.asc"
echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > "$R/etc/apt/sources.list.d/pgdg.list"
echo "deb [arch=amd64 signed-by=/opt/k/one.gpg,/opt/k/two.gpg] https://x bookworm main" > "$R/etc/apt/sources.list.d/multi.list"
echo "deb [signed-by=/root/k.asc] https://r bookworm main" > "$R/etc/apt/sources.list.d/root.list"
echo "deb [signed-by=keys/relative.gpg] https://rel bookworm main" > "$R/etc/apt/sources.list.d/rel.list"
printf 'Types: deb\nURIs: https://y\nSuites: bookworm\nSigned-By: /opt/k/three.gpg\n' > "$R/etc/apt/sources.list.d/y.sources"
printf 'Types: deb\nURIs: https://z\nSigned-By:\n -----BEGIN PGP PUBLIC KEY BLOCK-----\n /opt/k/inline.gpg\n -----END PGP PUBLIC KEY BLOCK-----\n' > "$R/etc/apt/sources.list.d/z.sources"
REV4A_FS_ROOT="$R" "$SRC/rev4a-apt" --list-config > "$TMP/baseline2.tmp"
# the baseline is the image: only the github files
printf '/etc/apt/sources.list.d/github-cli.list\n/usr/share/keyrings/githubcli-archive-keyring.gpg\n' > "$TMP/baseline2"
REV4A_FS_ROOT="$R" REV4A_APT_BASELINE="$TMP/baseline2" "$BIN/apt-get" install -y postgresql-client-17 >/dev/null 2>&1
S="$TMP/state/apt"
[ "$(cat "$S/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc" 2>/dev/null)" = "pgkey" ] && ok "signed-by key outside the apt dirs is saved" || bad "signed-by key outside the apt dirs is saved"
[ -f "$S/opt/k/one.gpg" ] && [ -f "$S/opt/k/two.gpg" ] && ok "comma-separated signed-by keys are saved" || bad "comma-separated signed-by keys are saved"
[ -f "$S/opt/k/three.gpg" ] && ok "deb822 Signed-By path is saved" || bad "deb822 Signed-By path is saved"
[ ! -e "$S/root" ] && ok "a key under /root is not saved" || bad "a key under /root is not saved"
[ ! -e "$S/opt/k/inline.gpg" ] && [ ! -e "$S/keys" ] && ok "inline and relative keys are ignored" || bad "inline and relative keys are ignored"
[ ! -e "$S/usr/share/keyrings/githubcli-archive-keyring.gpg" ] && ok "baseline keys are not saved" || bad "baseline keys are not saved"
# a key whose source is gone is pruned
rm -f "$R/etc/apt/sources.list.d/multi.list"
REV4A_FS_ROOT="$R" REV4A_APT_BASELINE="$TMP/baseline2" "$BIN/apt-get" install -y jq >/dev/null 2>&1
[ ! -e "$S/opt/k/one.gpg" ] && [ -f "$S/opt/k/three.gpg" ] && ok "keys of a deleted source are pruned" || bad "keys of a deleted source are pruned"
# restore into a fresh root: files back at the same paths, existing files untouched
R3="$TMP/root3"; rm -rf "$R3"; mkdir -p "$R3/opt/k"
echo "local" > "$R3/opt/k/three.gpg"
printf 'jq=1.6-2.1\n' > "$TMP/state/packages.txt"
REV4A_FS_ROOT="$R3" "$SRC/rev4a-packages-restore" >/dev/null 2>&1
[ "$(cat "$R3/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc" 2>/dev/null)" = "pgkey" ] && ok "restore puts the key back, creating directories" || bad "restore puts the key back, creating directories"
[ "$(cat "$R3/opt/k/three.gpg")" = "local" ] && ok "restore never overwrites an existing file" || bad "restore never overwrites an existing file"
[ -f "$R3/etc/apt/sources.list.d/pgdg.list" ] && ok "restore puts the source back" || bad "restore puts the source back"

# --- recorder refuses unsafe keys and protects backup destinations
reset
R="$TMP/root-record-safety"
S="$TMP/state/apt"
mkdir -p "$R/etc/apt/sources.list.d" "$R/etc/apt/keyrings" "$R/opt/keys/not-file" "$R/opt/linked" \
  "$S/opt/keys" "$TMP/untouched"
for dir in proc sys dev run; do
  mkdir -p "$R/$dir"
  touch "$R/$dir/key"
done
touch "$R/opt/keys/safe" "$R/opt/linked/safe" "$R/opt/keys/after" "$R/opt/keys/target"
ln -s ../../proc/key "$R/opt/keys/pseudo-link"
ln -s ../../proc/key "$R/opt/keys/"$'target\n'
ln -s $'target\n' "$R/opt/keys/newline-link"
ln -s "$R/dev/key" "$R/etc/apt/keyrings/pseudo-link"
ln -s "$R/run" "$R/opt/run-link"
dd if=/dev/zero of="$R/opt/keys/oversized" bs=1048576 count=1 2>/dev/null
printf x >> "$R/opt/keys/oversized"
printf 'untouched' > "$TMP/untouched/leaf"
ln -s "$TMP/untouched/leaf" "$S/opt/keys/safe"
ln -s "$TMP/untouched" "$S/opt/linked"
for key in /proc/key /sys/key /dev/key /run/key //./proc/key /opt/keys/pseudo-link /etc/apt/keyrings/pseudo-link /opt/keys/newline-link \
           /opt/run-link/key /opt/keys/oversized /opt/keys/not-file /opt/keys/safe /opt/linked/safe /opt/keys/after; do
  printf 'deb [signed-by=%s] https://example.invalid stable main\n' "$key"
done > "$R/etc/apt/sources.list.d/safety.list"
REV4A_FS_ROOT="$R" "$BIN/apt-get" install -y jq >/dev/null 2>"$TMP/err"; rc=$?
check "refusing unsafe recordings preserves the APT exit code" "0" "$rc"
for key in /proc/key /sys/key /dev/key /run/key /opt/keys/pseudo-link /etc/apt/keyrings/pseudo-link /opt/keys/newline-link \
           /opt/run-link/key /opt/keys/oversized /opt/keys/not-file; do
  [ ! -e "$S$key" ] && [ "$(grep -Fxc "[rev4a-apt] refused apt file $key" "$TMP/err")" = 1 ] \
    && ok "recorder refuses $key and warns once" || bad "recorder refuses $key and warns once"
done
[ ! -L "$S/opt/keys/safe" ] && [ -f "$S/opt/keys/safe" ] && printf 'untouched' | cmp -s - "$TMP/untouched/leaf" \
  && ok "recorder replaces the destination symlink without writing through it" \
  || bad "recorder replaces the destination symlink without writing through it"
[ ! -e "$TMP/untouched/safe" ] && grep -Fq 'refused apt backup of /opt/linked/safe (symlinked parent)' "$TMP/err" \
  && [ -f "$S/opt/keys/after" ] \
  && ok "recorder skips a symlinked destination parent and keeps going" \
  || bad "recorder skips a symlinked destination parent and keeps going"

# --- restore refuses unsafe saved files and still accepts a named custom key
reset
R="$TMP/root-restore-safety"
S="$TMP/state/apt"
mkdir -p "$S/etc/apt/sources.list.d" "$R/opt/keys" "$R/run"
for p in proc/key sys/key dev/key run/key opt/keys/oversized opt/keys/dangling opt/keys/live opt/run-link/key lib/mykeys/k.gpg; do
  mkdir -p "$S/$(dirname "$p")"
  touch "$S/$p"
  printf 'deb [signed-by=/%s] https://example.invalid stable main\n' "$p"
done > "$S/etc/apt/sources.list.d/safety.list"
printf 'deb [signed-by=/usr/local//share/./keyrings/custom.key] https://example.invalid stable main\n' \
  >> "$S/etc/apt/sources.list.d/safety.list"
mkdir -p "$S/usr/local/share/keyrings"
dd if=/dev/zero of="$S/usr/local/share/keyrings/custom.key" bs=1048576 count=1 2>/dev/null
dd if=/dev/zero of="$S/opt/keys/oversized" bs=1048576 count=1 2>/dev/null
printf x >> "$S/opt/keys/oversized"
ln -s "$TMP/untouched/missing" "$R/opt/keys/dangling"
ln -s "$TMP/untouched/leaf" "$R/opt/keys/live"
ln -s "$R/run" "$R/opt/run-link"
# Debian is usrmerged: /lib is a link into /usr. A key saved under /lib still restores.
mkdir -p "$R/usr/lib"
ln -s usr/lib "$R/lib"
REV4A_FS_ROOT="$R" "$SRC/rev4a-packages-restore" >"$TMP/restore.log" 2>&1
for p in /proc/key /sys/key /dev/key /run/key; do
  [ ! -e "$R$p" ] && [ ! -e "$S$p" ] \
    && grep -Fxq "[rev4a-packages] removed saved file $p (pseudo-filesystem path, never an apt key)" "$TMP/restore.log" \
    && ok "restore refuses $p, removes the saved copy and logs it" \
    || bad "restore refuses $p, removes the saved copy and logs it"
done
[ ! -e "$R/opt/keys/oversized" ] && grep -Fq 'ignored saved file /opt/keys/oversized (larger than 1 MiB)' "$TMP/restore.log" \
  && ok "restore refuses a saved key larger than 1 MiB" || bad "restore refuses a saved key larger than 1 MiB"
[ -L "$R/opt/keys/dangling" ] && [ ! -e "$TMP/untouched/missing" ] \
  && grep -Fq 'ignored saved file /opt/keys/dangling (destination is a symlink)' "$TMP/restore.log" \
  && ok "restore refuses a dangling destination symlink" || bad "restore refuses a dangling destination symlink"
[ -L "$R/opt/keys/live" ] && printf 'untouched' | cmp -s - "$TMP/untouched/leaf" \
  && grep -Fq 'ignored saved file /opt/keys/live (destination is a symlink)' "$TMP/restore.log" \
  && ok "restore refuses a live destination symlink" || bad "restore refuses a live destination symlink"
[ ! -e "$R/opt/run-link/key" ] \
  && grep -Fq 'ignored saved file /opt/run-link/key (its directory resolves outside the allowed paths)' "$TMP/restore.log" \
  && ok "restore refuses a symlinked parent pointing into a pseudo-filesystem" \
  || bad "restore refuses a symlinked parent pointing into a pseudo-filesystem"
[ -f "$R/usr/lib/mykeys/k.gpg" ] && grep -Fq 'restored /lib/mykeys/k.gpg' "$TMP/restore.log" \
  && ok "restore follows a usrmerged parent (/lib -> usr/lib) as the recorder did" \
  || bad "restore follows a usrmerged parent (/lib -> usr/lib) as the recorder did"
# The recorder squeezes repeated slashes before the pseudo-filesystem check: a link to
# //proc/... resolves to a path that still starts with // under bash.
sed -n '/^is_pseudo_fs_path()/,/^}/p' "$SRC/rev4a-apt" > "$TMP/pseudo.sh"
( . "$TMP/pseudo.sh"; is_pseudo_fs_path //proc/1/environ && ! is_pseudo_fs_path /usr//share/keyrings/k.gpg ) \
  && ok "recorder treats //proc as /proc" || bad "recorder treats //proc as /proc"
cmp -s "$S/usr/local/share/keyrings/custom.key" "$R/usr/local/share/keyrings/custom.key" \
  && ok "restore accepts a named key of exactly 1 MiB under /usr/local/share/keyrings" \
  || bad "restore accepts a named key of exactly 1 MiB under /usr/local/share/keyrings"

# --- trailing + : g++ is a package name, foo+ installs foo
reset
printf 'g++|4:12.2.0-3\nfoo|1.0\n' >> "$FAKE_DPKG_DB"
"$BIN/apt-get" install -y g++ foo+ >/dev/null 2>&1
check "g++ keeps its name, foo+ is recorded as foo" "foo=1.0
g++=4:12.2.0-3" "$(list)"
printf 'postgresql-client-17|17.2-1.pgdg120+1\nlibpq5|17.2-1.pgdg120+1\njq|1.6-2.1\nwget|1.21.3-1\n' > "$FAKE_DPKG_DB"

# --- simulation through apt configuration, short clusters
reset
for opts in "-o APT::Get::Simulate=true" "-oAPT::Get::Simulate=yes" "-o apt::get::download-only=1" \
            "--option=APT::Get::Simulate=TRUE" "--option APT::Get::Download-Only=True"; do
  # shellcheck disable=SC2086
  "$BIN/apt-get" $opts install jq >/dev/null 2>&1
  [ ! -f "$LIST" ] && ok "[$opts] is not recorded" || bad "[$opts] is not recorded" "$(list)"
  reset
done
for opts in "-o APT::Get::Simulate=false" "-ostuff" "-o Acquire::Foo=true" "-yt bookworm" "-qq -t bookworm"; do
  # shellcheck disable=SC2086
  "$BIN/apt-get" $opts install jq >/dev/null 2>&1
  [ "$(list)" = "jq=1.6-2.1" ] && ok "[$opts] is recorded" || bad "[$opts] is recorded" "$(list)"
  reset
done

# --- one stderr line on a recording failure, no mkdir/mktemp noise
reset
REV4A_STATE_DIR="$TMP/blocked/file/state" "$BIN/apt-get" install jq >/dev/null 2>"$TMP/err"
check "a recording failure prints exactly one line" "1" "$(wc -l < "$TMP/err" | tr -d ' ')"
grep -q '^\[rev4a-apt\] ' "$TMP/err" && ok "that line carries the prefix" || bad "that line carries the prefix" "$(cat "$TMP/err")"

# --- list sanitizing in the recorder: bad lines are dropped, CR stripped
reset
mkdir -p "$TMP/state"
printf 'wget=1.21.3-1\r\n-evil=1\n# c\nBad Name=2\n' > "$LIST"
"$BIN/apt-get" install jq >/dev/null 2>"$TMP/err"
check "invalid lines are dropped when the list is rewritten" "jq=1.6-2.1
wget=1.21.3-1" "$(list)"
grep -q "ignored 2 invalid" "$TMP/err" && ok "the recorder logs the ignored lines" || bad "the recorder logs the ignored lines" "$(cat "$TMP/err")"

# --- lock: a live holder makes the recorder skip (command unaffected); a stale lock is taken over
reset
mkdir -p "$TMP/state/.packages.lock"
sleep 30 & holder=$!
echo "$holder" > "$TMP/state/.packages.lock/pid"
out=$("$BIN/apt-get" install jq 2>"$TMP/err"); rc=$?
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
check "a held lock does not fail the command" "0" "$rc"
check "a held lock does not change the output" "fake apt: install jq" "$out"
[ ! -f "$LIST" ] && ok "a held lock skips recording" || bad "a held lock skips recording"
check "a held lock logs one line" "1" "$(wc -l < "$TMP/err" | tr -d ' ')"
rm -rf "$TMP/state/.packages.lock"; mkdir -p "$TMP/state/.packages.lock"; echo 999999 > "$TMP/state/.packages.lock/pid"
"$BIN/apt-get" install jq >/dev/null 2>&1
check "a stale lock is taken over" "jq=1.6-2.1" "$(list)"
[ ! -e "$TMP/state/.packages.lock" ] && ok "the lock is released" || bad "the lock is released"

# --- restore: fakes for apt-get and apt-cache
# Written in small chunks: bash 3.2 can hang on a large here-document.
: > "$TMP/fake-apt2"
cat >> "$TMP/fake-apt2" <<'FAKE'
#!/bin/bash
echo "$*" >> "$FAKE_APT_LOG"
add() {
  grep -v "^$1|" "$FAKE_DPKG_DB" > "$FAKE_DPKG_DB.new"
  printf '%s|%s\n' "$1" "$2" >> "$FAKE_DPKG_DB.new"
  mv "$FAKE_DPKG_DB.new" "$FAKE_DPKG_DB"
}
downgrade_refusal() {
  echo 'E: Packages were downgraded and -y was used without --allow-downgrades.'
  exit 100
}
case "$*" in
FAKE
cat >> "$TMP/fake-apt2" <<'FAKE'
  *" update") exit 0 ;;
  *"install -y old=1.0") echo "E: Version '1.0' for 'old' was not found"; exit 100 ;;
  *"install -y old") add old 2.0; exit 0 ;;
  *"install -y same=3.0") echo "E: Version '3.0' for 'same' was not found"; exit 100 ;;
FAKE
cat >> "$TMP/fake-apt2" <<'FAKE'
  *"install -y same") add same 3.0; exit 0 ;;
  *"install -y gen=1.0") echo "E: Some generic failure"; exit 100 ;;
  *"install -y gen") add gen 1.5; exit 0 ;;
  *"install -y drift=1.0") add drift 1.1; exit 0 ;;
FAKE
cat >> "$TMP/fake-apt2" <<'FAKE'
  *"install -y fine=1.0") add fine 1.0; exit 0 ;;
  *"install -y locked="*|*"install -y locked") echo "E: Could not get lock /var/lib/dpkg/lock"; exit 100 ;;
  *"install -y adv=1.0") cat "$FAKE_ADV_FILE"; exit 100 ;;
  *"install -y slow=1.0") sleep 30; exit 0 ;;
FAKE
cat >> "$TMP/fake-apt2" <<'FAKE'
  *"install -y bad="*|*"install -y bad") echo "E: Unable to locate package bad"; exit 100 ;;
  *"install -y network=1.0") echo "E: Failed to fetch archive"; exit 100 ;;
  *"install -y postgresql=19+297.pgdg12+1")
    add postgresql 19+297.pgdg12+1
    add postgresql-client-17 17.12-1.pgdg12+1 ;;
FAKE
cat >> "$TMP/fake-apt2" <<'FAKE'
  *"install -y postgresql-client-17=17.11-1.pgdg12+2") downgrade_refusal ;;
  *"install -y postgresql-client-17") add postgresql-client-17 17.12-1.pgdg12+1 ;;
  *"install -y downgrade-fails=1.0") downgrade_refusal ;;
  *"install -y downgrade-fails") echo "E: Bare-name install failed"; exit 100 ;;
  *"install -y older=17.11") add older 17.11 ;;
FAKE
cat >> "$TMP/fake-apt2" <<'FAKE'
  *"install -y recovered=1.0") add recovered 1.1; echo "E: Dependency setup failed"; exit 100 ;;
  *"install -y still-older=2.0") add still-older 1.0; echo "E: Dependency setup failed"; exit 100 ;;
FAKE
cat >> "$TMP/fake-apt2" <<'FAKE'
  *"install -y exactdep=1.0") printf " exactdep : Depends: libx (= 1.0) but 1.1 is to be installed\nE: Unable to correct problems, you have held broken packages.\n"; exit 100 ;;
  *"install -y exactdep") add exactdep 1.1 ;;
  *"install -y brokendep="*|*"install -y brokendep") printf " brokendep : Depends: liby but it is not going to be installed\nE: Unable to correct problems, you have held broken packages.\n"; exit 100 ;;
FAKE
cat >> "$TMP/fake-apt2" <<'FAKE'
esac
exit 0
FAKE
cat > "$TMP/fake-apt-cache" <<'FAKE'
#!/bin/bash
if [ "$1" = madison ]; then
  case "$2" in
    gen|locked|network) echo " $2 | 1.5 | http://deb.example bookworm/main amd64 Packages" ;;
  esac
fi
exit 0
FAKE
chmod +x "$TMP/fake-apt2" "$TMP/fake-apt-cache"
export FAKE_APT_LOG="$TMP/apt2.log"
export REV4A_REAL_APT_CACHE="$TMP/fake-apt-cache"
jget() { # jget <file> <js expression on s>
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.stdout.write(String(eval(process.argv[2])))' "$1" "$2"
}
: > "$FAKE_DPKG_DB"
reset; : > "$FAKE_APT_LOG"
mkdir -p "$TMP/state"
printf 'old=1.0\nbad=1.0\nlocked=1.0\nnetwork=1.0\nsame=3.0\nfine=1.0\ndrift=1.0\ngen=1.0\n' > "$LIST"
REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" >"$TMP/restore.log" 2>&1
ST="$TMP/state/packages-status.json"
check "restore: partial when some packages fail" "partial" "$(jget "$ST" 's.state')"
check "restore: restored lists every reinstalled package" "old,same,fine,drift,gen" "$(jget "$ST" 's.restored.join(",")')"
check "restore: versionChanged only where the installed version differs" "old,drift,gen" "$(jget "$ST" 's.versionChanged.join(",")')"
check "restore: failed lists the real failures" "bad,locked,network" "$(jget "$ST" 's.failed.map(f=>f.name).join(",")')"
grep -q "install -y locked$" "$FAKE_APT_LOG" && bad "a lock error does not fall back to the bare name" || ok "a lock error does not fall back to the bare name"
grep -q "install -y network$" "$FAKE_APT_LOG" && bad "a network error does not fall back to the bare name" || ok "a network error does not fall back to the bare name"
grep -q "install -y bad$" "$FAKE_APT_LOG" && bad "an unknown package does not fall back" || ok "an unknown package does not fall back"
grep -q "install -y gen$" "$FAKE_APT_LOG" && ok "madison saying the version is gone allows the fallback" || bad "madison saying the version is gone allows the fallback"
[ -z "$(ls -A "$TMP/state" | grep '^\.packages-run')" ] && ok "restore leaves no work directory" || bad "restore leaves no work directory"

# --- restore accepts a newer version already in the image without running apt
reset; : > "$FAKE_APT_LOG"
mkdir -p "$TMP/state"
printf 'postgresql-client-17|17.12-1.pgdg12+1\n' > "$FAKE_DPKG_DB"
printf 'postgresql-client-17=17.11-1.pgdg12+2\n' > "$LIST"
check "the plan preview still lists only missing packages" "" "$("$SRC/rev4a-packages-restore" --plan)"
REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1
check "a newer package in the image needs nothing (a plain restart stays quiet)" "nothing-to-do||" \
  "$(jget "$ST" '[s.state,s.restored,s.versionChanged].join("|")')"
check "a newer package in the image does not need apt" "" "$(cat "$FAKE_APT_LOG")"

# --- restore rechecks a package pulled in by an earlier install
reset; : > "$FAKE_APT_LOG"; : > "$FAKE_DPKG_DB"
mkdir -p "$TMP/state"
printf 'postgresql=19+297.pgdg12+1\npostgresql-client-17=17.11-1.pgdg12+2\n' > "$LIST"
REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1
check "a newly pulled-in dependency is restored with a version change" "ok|postgresql,postgresql-client-17|postgresql-client-17" \
  "$(jget "$ST" '[s.state,s.restored,s.versionChanged].join("|")')"
check "a newly pulled-in dependency needs no apt install of its own" "-o DPkg::Lock::Timeout=120 update
-o DPkg::Lock::Timeout=120 install -y postgresql=19+297.pgdg12+1" "$(cat "$FAKE_APT_LOG")"

# --- downgrade refusal retries the bare name, and a failed retry keeps its error
reset; : > "$FAKE_APT_LOG"; : > "$FAKE_DPKG_DB"
mkdir -p "$TMP/state"
recorded='postgresql-client-17=17.11-1.pgdg12+2
downgrade-fails=1.0'
printf '%s\n' "$recorded" > "$LIST"
REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1; rc=$?
check "a failed downgrade fallback keeps the restore exit code" "0" "$rc"
check "a successful downgrade fallback is restored with a version change" "partial|postgresql-client-17|postgresql-client-17" \
  "$(jget "$ST" '[s.state,s.restored,s.versionChanged].join("|")')"
check "a failed downgrade fallback reports the bare-name error" "downgrade-fails: E: Bare-name install failed" \
  "$(jget "$ST" 's.failed.map(f=>f.name+": "+f.error).join(",")')"
check "downgrade fallback tries the recorded version and then the bare name" "-o DPkg::Lock::Timeout=120 update
-o DPkg::Lock::Timeout=120 install -y postgresql-client-17=17.11-1.pgdg12+2
-o DPkg::Lock::Timeout=120 install -y postgresql-client-17
-o DPkg::Lock::Timeout=120 install -y downgrade-fails=1.0
-o DPkg::Lock::Timeout=120 install -y downgrade-fails" "$(cat "$FAKE_APT_LOG")"
grep -Fq 'installing postgresql-client-17 (version 17.11-1.pgdg12+2 would downgrade installed packages)' "$TMP/restore.log" \
  && ok "the downgrade fallback reason is logged" || bad "the downgrade fallback reason is logged"
check "restore preserves the recorded versions" "$recorded" "$(list)"

# --- restore leaves an installed (older) package alone and checks versions even after apt fails
reset; : > "$FAKE_APT_LOG"
mkdir -p "$TMP/state"
printf 'older|17.9\n' > "$FAKE_DPKG_DB"
printf 'older=17.11\nrecovered=1.0\nstill-older=2.0\n' > "$LIST"
REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1
grep -q 'install -y older' "$FAKE_APT_LOG" && bad "an installed older version is left alone" || ok "an installed older version is left alone"
check "a sufficient version found after apt fails is restored" "recovered|recovered" \
  "$(jget "$ST" '[s.restored,s.versionChanged].join("|")')"
check "an insufficient version found after apt fails is still failed" "still-older" \
  "$(jget "$ST" 's.failed.map(f=>f.name).join(",")')"

# --- an exact-version dependency on an older version falls back to the bare name;
#     any other dependency problem stays a failure
reset; : > "$FAKE_APT_LOG"; : > "$FAKE_DPKG_DB"
mkdir -p "$TMP/state"
printf 'exactdep=1.0\nbrokendep=1.0\n' > "$LIST"
REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1
check "an exact-version dependency conflict is restored at the available version" "partial|exactdep|exactdep|brokendep" \
  "$(jget "$ST" '[s.state,s.restored,s.versionChanged,s.failed.map(f=>f.name)].join("|")')"
grep -q "install -y exactdep$" "$FAKE_APT_LOG" && ok "an exact-version dependency conflict tries the bare name" || bad "an exact-version dependency conflict tries the bare name"
grep -q "install -y brokendep$" "$FAKE_APT_LOG" && bad "another dependency problem does not fall back" || ok "another dependency problem does not fall back"
grep -Fq 'installing exactdep (version 1.0 needs a dependency older than the installed one)' "$TMP/restore.log" \
  && ok "the dependency fallback reason is logged" || bad "the dependency fallback reason is logged"

# --- a held package ("hi") is installed: recorded, and a restart leaves it alone
reset; : > "$FAKE_APT_LOG"
printf 'held|1.0|hi \n' > "$FAKE_DPKG_DB"
"$BIN/apt-get" install held >/dev/null 2>&1
check "a held package is recorded" "held=1.0" "$(list)"
REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1
check "a held package needs nothing at restart" "nothing-to-do||" \
  "$(jget "$ST" '[s.state,s.restored,s.failed].join("|")')"
check "a held package does not run apt at restart" "" "$(cat "$FAKE_APT_LOG")"

# --- without executable dpkg, version-aware shortcuts are disabled
reset; : > "$FAKE_APT_LOG"
mkdir -p "$TMP/state"
printf 'older|17.9\n' > "$FAKE_DPKG_DB"
printf 'older=17.11\npostgresql=19+297.pgdg12+1\npostgresql-client-17=17.11-1.pgdg12+2\n' > "$LIST"
REV4A_REAL_DPKG="$TMP/missing-dpkg" REV4A_REAL_APT_GET="$TMP/fake-apt2" \
  "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1; rc=$?
check "missing dpkg keeps the restore exit code" "0" "$rc"
check "missing dpkg restores only packages absent at plan time" "ok|postgresql,postgresql-client-17|postgresql-client-17|" \
  "$(jget "$ST" '[s.state,s.restored,s.versionChanged,s.failed].join("|")')"
check "missing dpkg still attempts a package pulled in during restore" "-o DPkg::Lock::Timeout=120 update
-o DPkg::Lock::Timeout=120 install -y postgresql=19+297.pgdg12+1
-o DPkg::Lock::Timeout=120 install -y postgresql-client-17=17.11-1.pgdg12+2
-o DPkg::Lock::Timeout=120 install -y postgresql-client-17" "$(cat "$FAKE_APT_LOG")"

# --- status JSON stays valid with adversarial errors at the 300-character cut
: > "$FAKE_DPKG_DB"
badjson=0
k=290
while [ $k -le 305 ]; do
  reset
  mkdir -p "$TMP/state"
  printf 'adv=1.0\n' > "$LIST"
  x=$(printf '%*s' "$k" '' | tr ' ' 'x')
  printf 'first\nline "two"\n%s\\"\\\\"\t\r\001\002 end"\\' "$x" > "$TMP/adv.txt"
  FAKE_ADV_FILE="$TMP/adv.txt" REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" >/dev/null 2>&1
  len=$(jget "$ST" 's.failed[0].error.length' 2>/dev/null)
  if [ -z "$len" ] || [ "$len" -gt 300 ]; then badjson=$((badjson + 1)); echo "       cut=$k len=[$len]"; fi
  k=$((k + 1))
done
check "status JSON parses with quotes and backslashes at every cut" "0" "$badjson"

# --- restore writes only apt paths and the keys a saved source names
reset
R4="$TMP/root4"; rm -rf "$R4"; mkdir -p "$R4"
for p in etc/apt/sources.list.d/a.list opt/k2/a.gpg etc/cron.d/new etc/ld.so.preload usr/share/keyrings/x.gpg opt/other/b.gpg; do
  mkdir -p "$TMP/state/apt/$(dirname "$p")"; echo "$p" > "$TMP/state/apt/$p"
done
echo "deb [signed-by=/opt/k2/a.gpg] https://a bookworm main" > "$TMP/state/apt/etc/apt/sources.list.d/a.list"
REV4A_FS_ROOT="$R4" "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1
[ -f "$R4/etc/apt/sources.list.d/a.list" ] && [ -f "$R4/opt/k2/a.gpg" ] && [ -f "$R4/usr/share/keyrings/x.gpg" ] \
  && ok "restore puts back apt files and a key a saved source names" || bad "restore puts back apt files and a key a saved source names"
[ ! -e "$R4/etc/cron.d/new" ] && [ ! -e "$R4/etc/ld.so.preload" ] && [ ! -e "$R4/opt/other/b.gpg" ] \
  && ok "restore ignores any other saved path" || bad "restore ignores any other saved path"
grep -q "ignored saved file /etc/cron.d/new" "$TMP/restore.log" && ok "each ignored path is logged" || bad "each ignored path is logged"

printf 'jq|1.6-2.1\n' > "$FAKE_DPKG_DB"
# --- lock recovery: reused live pid with an old lock, no pid file, unwritable state dir
reset
mkdir -p "$TMP/state/.packages.lock"
sleep 30 & holder=$!
echo "$holder" > "$TMP/state/.packages.lock/pid"
touch -t 200001010000 "$TMP/state/.packages.lock"
"$BIN/apt-get" install jq >/dev/null 2>&1
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
check "a lock older than a minute is stale even with a live pid" "jq=1.6-2.1" "$(list)"
reset
mkdir -p "$TMP/state/.packages.lock"
t0=$(date +%s)
"$BIN/apt-get" install jq >/dev/null 2>&1
t1=$(date +%s)
check "a lock without a pid file is taken over" "jq=1.6-2.1" "$(list)"
[ $((t1 - t0)) -le 4 ] && ok "that takeover takes about 2 seconds" || bad "that takeover takes about 2 seconds" "took $((t1 - t0))s"
reset
mkdir -p "$TMP/state"; chmod 555 "$TMP/state"
"$BIN/apt-get" install jq >/dev/null 2>"$TMP/err"; rc=$?
chmod 755 "$TMP/state"
check "an unwritable state dir keeps the exit code" "0" "$rc"
grep -q "not writable" "$TMP/err" && ok "an unwritable state dir is named as such" || bad "an unwritable state dir is named as such" "$(cat "$TMP/err")"

# --- deb822 Signed-By continuation lines
reset
R="$TMP/root5"; rm -rf "$R"
mkdir -p "$R/etc/apt/sources.list.d" "$R/opt/k"
for k in c1 c2 c3 c4 fake; do echo "$k" > "$R/opt/k/$k.gpg"; done
printf 'Types: deb\nSigned-By:\n /opt/k/c1.gpg\n /opt/k/c2.gpg\nSuites: x\n' > "$R/etc/apt/sources.list.d/c.sources"
printf 'Types: deb\nSigned-By: /opt/k/c3.gpg\n /opt/k/c4.gpg\nSuites: y\n' > "$R/etc/apt/sources.list.d/d.sources"
printf 'Types: deb\nSigned-By:\n -----BEGIN PGP PUBLIC KEY BLOCK-----\n /opt/k/fake.gpg\n -----END PGP PUBLIC KEY BLOCK-----\nSuites: z\n' > "$R/etc/apt/sources.list.d/e.sources"
: > "$TMP/baseline5"
REV4A_FS_ROOT="$R" REV4A_APT_BASELINE="$TMP/baseline5" "$BIN/apt-get" install jq >/dev/null 2>&1
S="$TMP/state/apt"
[ -f "$S/opt/k/c1.gpg" ] && [ -f "$S/opt/k/c2.gpg" ] && ok "Signed-By paths on indented continuation lines are saved" || bad "Signed-By paths on indented continuation lines are saved"
[ -f "$S/opt/k/c3.gpg" ] && [ -f "$S/opt/k/c4.gpg" ] && ok "Signed-By value followed by a continuation line is saved" || bad "Signed-By value followed by a continuation line is saved"
[ ! -e "$S/opt/k/fake.gpg" ] && ok "a line inside an inline armored key is not a path" || bad "a line inside an inline armored key is not a path"

# --- the 300-character cut is on characters, in any locale
: > "$FAKE_DPKG_DB"
reset
mkdir -p "$TMP/state"
printf 'adv=1.0\n' > "$LIST"
x=$(printf '%*s' 298 '' | tr ' ' 'x')
printf '%s\342\202\254\342\202\254\342\202\254\342\202\254\n' "$x" > "$TMP/adv.txt"
LC_ALL=C FAKE_ADV_FILE="$TMP/adv.txt" REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" >/dev/null 2>&1
ST="$TMP/state/packages-status.json"
check "a multibyte cut leaves valid text" "ok" "$(jget "$ST" 's.failed[0].error.length<=300 && !s.failed[0].error.includes("�") ? "ok" : "bad:"+s.failed[0].error.length')"

# --- half-configured dpkg is repaired first
reset
mkdir -p "$TMP/state"
printf 'fine=1.0\n' > "$LIST"
: > "$FAKE_DPKG_DB"
echo x > "$TMP/broken"
FAKE_BROKEN="$TMP/broken" REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" >"$TMP/restore.log" 2>&1
grep -q -- "--configure -a" "$TMP/broken.log" 2>/dev/null && [ ! -e "$TMP/broken" ] && ok "restore runs dpkg --configure -a when dpkg is half-configured" || bad "restore runs dpkg --configure -a when dpkg is half-configured"
reset
mkdir -p "$TMP/state"; printf 'fine=1.0\n' > "$LIST"; : > "$FAKE_DPKG_DB"; rm -f "$TMP/broken.log"
FAKE_BROKEN="$TMP/broken" REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" >/dev/null 2>&1
[ ! -e "$TMP/broken.log" ] && ok "restore leaves a healthy dpkg alone" || bad "restore leaves a healthy dpkg alone"

# --- the deadline covers the whole run (a stand-in timeout(1) where the system has none)
FAKEBIN="$TMP/fakebin"
mkdir -p "$FAKEBIN"
printf '%s\n' '#!/bin/bash' 'shift 3' '"$@" & p=$!' 'sleep 1' 'kill $p 2>/dev/null; wait $p 2>/dev/null; exit 124' > "$FAKEBIN/timeout"
chmod +x "$FAKEBIN/timeout"
RUNPATH=$PATH
command -v timeout >/dev/null 2>&1 || RUNPATH="$FAKEBIN:$PATH"
: > "$FAKE_DPKG_DB"
reset
mkdir -p "$TMP/state"
printf 'slow=1.0\nfine=1.0\n' > "$LIST"
t0=$(date +%s)
PATH=$RUNPATH REV4A_PACKAGES_TIMEOUT=2 REV4A_REAL_APT_GET="$TMP/fake-apt2" "$SRC/rev4a-packages-restore" >/dev/null 2>&1
t1=$(date +%s)
[ $((t1 - t0)) -lt 20 ] && ok "a run that exceeds the deadline is stopped" || bad "a run that exceeds the deadline is stopped" "took $((t1 - t0))s"
check "timed-out packages are reported failed" "slow,fine" "$(jget "$ST" 's.failed.map(f=>f.name).join(",")')"
check "timed-out state is failed" "failed" "$(jget "$ST" 's.state')"

echo
# --- apt exiting 0 without installing the package is a failure, not a restore
reset; : > "$FAKE_DPKG_DB"
mkdir -p "$TMP/state"
printf 'ghost=1.0\n' > "$LIST"
REV4A_REAL_APT_GET="$TMP/fake-apt" "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1
grep -q '"failed": \[{"name": "ghost"' "$TMP/state/packages-status.json" && ok "apt success without the package is reported failed" || bad "apt success without the package is reported failed" "$(cat "$TMP/state/packages-status.json")"

# --- a dependency problem never falls back to the bare name
reset; : > "$FAKE_APT_LOG"; : > "$FAKE_DPKG_DB"
cat > "$TMP/fake-apt-broken" <<'FAKE'
#!/bin/bash
echo "$*" >> "$FAKE_APT_LOG"
case "$*" in *update*) exit 0 ;; esac
echo "E: Unable to correct problems, you have held broken packages."
exit 100
FAKE
chmod +x "$TMP/fake-apt-broken"
mkdir -p "$TMP/state"
printf 'brk=1.0\n' > "$LIST"
REV4A_REAL_APT_GET="$TMP/fake-apt-broken" "$SRC/rev4a-packages-restore" > "$TMP/restore.log" 2>&1
grep -q 'install -y brk$' "$FAKE_APT_LOG" && bad "held broken packages does not fall back" || ok "held broken packages does not fall back"
echo "$PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
