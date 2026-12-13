#!/usr/bin/env bash
# backup.sh — archive Rev4a's own data directory
#
# Usage:
#   bash scripts/backup.sh                    # archive into ~/rev4a-backups/
#   bash scripts/backup.sh /path/to/backups   # custom destination
#
# What it archives: the whole Rev4a data directory — $REV4A_DATA_DIR when set,
# otherwise ~/.config/rev4a (the same rule as lib/rev4a-paths.ts). That is `.env`
# (secrets and configuration), everything under `data/` (events.db, metrics.db and
# credentials.db with their -wal/-shm files, provider-keys.json, agents-token.json, model
# overrides, the update log) and `shared/` (shared skills and rules). New files there are included
# automatically.
#
# Not included: agent volumes (the cold backups in the dashboard cover those), the agent
# backup archives in backups/ (plain agent-*.tar.gz files, often gigabytes: copy that folder
# yourself, it is safe to copy while Rev4a runs), the installed package, node_modules, .next.
#
# The archive holds every Rev4a secret in plain text: it is created with mode 0600, and a
# destination directory the script creates gets mode 0700 (an existing one is left as it
# is). Keep a copy off the machine, stored securely.
# For a fully consistent database copy, stop Rev4a first (`systemctl stop rev4a`);
# a copy taken while it runs is normally fine, since SQLite keeps its WAL alongside.
set -euo pipefail
unset CDPATH

DATA_DIR="${REV4A_DATA_DIR:-${HOME}/.config/rev4a}"
BACKUP_DIR="${1:-${HOME}/rev4a-backups}"
[[ "$DATA_DIR" = /* ]] || DATA_DIR="./$DATA_DIR"
[[ "$BACKUP_DIR" = /* ]] || BACKUP_DIR="./$BACKUP_DIR"

if [[ ! -d "$DATA_DIR" ]]; then
  echo "Error: Rev4a data directory not found: $DATA_DIR" >&2
  echo "Set REV4A_DATA_DIR if Rev4a keeps its data elsewhere." >&2
  exit 1
fi
# Let archive validation report a file symlink or a dangling link at either path.
if [[ ! -f "$DATA_DIR/.env" && ! -d "$DATA_DIR/data" && ! -L "$DATA_DIR/data" &&
      ( ! -L "$DATA_DIR/.env" || -d "$DATA_DIR/.env" ) ]]; then
  echo "Error: $DATA_DIR has neither .env nor data/ — refusing to archive an unrelated directory." >&2
  exit 1
fi

umask 077
mkdir -p "$BACKUP_DIR"

# Keep this function in sync with scripts/restore.sh.
create_archive() {
  local archive="$1" mode="$2" destination source entry target links
  local statuses=(0 0 0)
  destination="$(cd -P -- "${archive%/*}/" && printf '%s/' "${PWD%/}")" || return 1
  source="$(cd -P -- "$DATA_DIR" && printf '%s/' "${PWD%/}")" || return 1
  case "$destination" in
    "$source"*) echo "Error: the destination is inside the data directory." >&2; return 1 ;;
  esac

  # Reserve the name before installing cleanup, so a failed second backup in
  # the same second cannot overwrite or remove the first.
  set -o noclobber
  exec 3> "$archive" || return 1
  set +o noclobber
  ARCHIVE_IN_PROGRESS="$archive"
  trap 'rm -f -- "$ARCHIVE_IN_PROGRESS"' EXIT
  trap '${ARCHIVE_ABORT_HOOK:-:}; exit 143' TERM

  # A failed enumeration can produce a readable but incomplete archive.
  # Check the status of each stage separately.
  if (cd -- "$source" && find . -mindepth 1 -maxdepth 1 ! -name backups -print0) | (
    cd -- "$source" || exit 1
    while IFS= read -r -d '' entry; do
      # For restore, the listing also catches links added after the preflight.
      if [[ "$mode" == backup && -L "$entry" && -d "$entry" ]]; then
        target="$(cd -P -- "$entry" && printf '%s/' "${PWD%/}")" || exit 1
        case "$destination" in
          "$target"*) echo "Error: the destination is inside the archived directory $entry." >&2; exit 1 ;;
        esac
        # The final component is a directory. bsdtar strips a bare trailing
        # slash, but /. makes the symlink an intermediate path component.
        entry="$entry/."
      fi
      printf '%s\0' "$entry" || exit 1
    done
  ) | tar -C "$source" --null -T - -czf - >&3; then
    :
  else
    statuses=("${PIPESTATUS[@]}")
  fi
  exec 3>&-
  if [[ "${statuses[0]}" -ne 0 ]]; then
    echo "Error: could not enumerate the entries to archive from $DATA_DIR." >&2
    return 1
  fi
  [[ "${statuses[1]}" -eq 0 ]] || return 1

  # Read the full listing and propagate tar errors, even when grep finds nothing.
  links="$(tar -tvzf "$archive" | { grep -E '^[lh]' || [[ $? -eq 1 ]]; })" || return 1
  if [[ -n "$links" ]]; then
    printf 'Error: %s contains links that restore.sh refuses:\n%s\n' "$archive" "$links" >&2
    return 1
  fi
  if [[ "${statuses[2]}" -ne 0 && "$mode" == restore ]]; then
    return 1
  fi
  chmod 600 "$archive" || return 1
  trap - EXIT TERM
  if [[ "${statuses[2]}" -ne 0 ]]; then
    printf 'Warning: some files changed or could not be read while archiving. The archive was kept and may be incomplete: %s\n' "$archive" >&2
    return 1
  fi
}

ARCHIVE="${BACKUP_DIR}/rev4a-backup-$(date -u +%Y%m%d-%H%M%S).tar.gz"
echo "Backing up Rev4a data"
echo "  Source: $DATA_DIR"
echo "  Target: $ARCHIVE"

create_archive "$ARCHIVE" backup

echo ""
echo "Backup complete: $(tar -tzf "$ARCHIVE" | grep -vc '/$') files, $(du -h "$ARCHIVE" | cut -f1)"
echo "It contains plain-text secrets (.env, keys, credentials): keep a copy off this machine, stored securely."
echo "To restore: bash scripts/restore.sh $ARCHIVE"
