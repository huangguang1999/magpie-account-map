#!/bin/bash
# Copies the Billing plugin's sync files between this computer and another one over SSH.
#
#   sync-over-ssh.sh <local-sync-dir> <host>:<remote-sync-dir>
#   sync-over-ssh.sh ~/.config/magpie/magpie-account-map/sync studio:.config/magpie/magpie-account-map/sync
#
# The remote folder is relative to the remote home folder. A second argument without "host:"
# is a folder on this computer (handy for a mounted drive, and for the tests).
#
# Each computer writes only its own <machine id>.json in the sync folder. The script sends this
# computer's file and brings back the others', never the other way round, so a copy can't
# overwrite the file it came from. This computer's id is read from machine.json, which the
# plugin keeps next to the sync folder when syncDir is "sync" (the usual setup); set
# SYNC_SELF_ID=<id> when the sync folder is elsewhere. Until the plugin has written machine.json
# both sides are copied with --update. Files are compared by checksum, not by time: openrsync,
# the rsync on macOS, keeps file times only to the second. Files starting with "." (half-written
# ones) and anything that isn't *.json are left alone. Run it every few minutes from launchd or
# cron; it prints nothing unless something fails. Uses only ssh and rsync.
set -euo pipefail

usage="usage: sync-over-ssh.sh <local-sync-dir> <host>:<remote-sync-dir>"
local_dir=${1:?$usage}
remote=${2:?$usage}

mkdir -p "$local_dir"
chmod 700 "$local_dir"

self_id=${SYNC_SELF_ID:-}
if [[ -z "$self_id" && -f "$local_dir/../machine.json" ]]; then
  self_id=$(sed -n 's/.*"id": *"\(m_[0-9a-f]\{12\}\)".*/\1/p' "$local_dir/../machine.json" | head -n 1)
fi
if [[ -n "$self_id" ]]; then
  [[ "$self_id" =~ ^[A-Za-z0-9_-]{1,64}$ ]] || { echo "bad SYNC_SELF_ID: $self_id" >&2; exit 2; }
  send=(-a -c --include="$self_id.json" --exclude='*')
  fetch=(-a -c -u --exclude='.*' --exclude="$self_id.json" --include='*.json' --exclude='*')
else
  send=(-a -c -u --exclude='.*' --include='*.json' --exclude='*')
  fetch=("${send[@]}")
fi

if [[ "$remote" == *:* ]]; then
  host=${remote%%:*}
  remote_dir=${remote#*:}
  [[ -n "$host" && -n "$remote_dir" ]] || { echo "$usage" >&2; exit 2; }
  ssh_cmd="ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=2"
  quoted_dir=$(printf '%q' "$remote_dir")
  # 推送时顺便在对方建好文件夹（只允许本人读写），之后再拉回对方的文件
  rsync "${send[@]}" --timeout=120 -e "$ssh_cmd" \
    --rsync-path="mkdir -p $quoted_dir && chmod 700 $quoted_dir && rsync" \
    "$local_dir/" "$host:$remote_dir/"
  rsync "${fetch[@]}" --timeout=120 -e "$ssh_cmd" "$host:$remote_dir/" "$local_dir/"
else
  mkdir -p "$remote"
  chmod 700 "$remote"
  rsync "${send[@]}" "$local_dir/" "$remote/"
  rsync "${fetch[@]}" "$remote/" "$local_dir/"
fi
