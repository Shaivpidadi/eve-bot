#!/bin/bash
# Installs a reviewed allowlist for eve's Mac companion (docs/mac.md), where only root can change it:
#
#   sudo scripts/install-allowlist.sh path/to/allowlist.json
#
# It copies the file to /Library/Application Support/eve-bot/allowlist.json, owned by root:wheel,
# mode 644, with no access-control lists, and the folder root:wheel 755. It copies first, then shows
# you exactly what was copied and asks before putting it in place, so a source file changed after you
# reviewed it cannot slip in. The companion re-reads the file on its next poll; no restart is needed.
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin

DIR="/Library/Application Support/eve-bot"
DEST="$DIR/allowlist.json"

die() { echo "install-allowlist: $*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run it with sudo: sudo $0 <allowlist.json>"
[ $# -ge 1 ] && [ $# -le 2 ] || die "usage: sudo $0 <allowlist.json> [--yes]"
SRC="$1"
YES="${2:-}"
[ -z "$YES" ] || [ "$YES" = "--yes" ] || die "usage: sudo $0 <allowlist.json> [--yes]"
[ -f "$SRC" ] && [ ! -L "$SRC" ] || die "$SRC is not a plain file (a link is refused)."

[ ! -L "$DIR" ] || die "$DIR is a link; remove it first."
# The folder: root's, readable by all, writable only by root, no ACLs.
install -d -o root -g wheel -m 755 "$DIR"
chown root:wheel "$DIR"
chmod 755 "$DIR"
chmod -N "$DIR" 2>/dev/null || true

TMP="$(mktemp "$DIR/.allowlist.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
# From here on only the root-owned copy is read.
cat -- "$SRC" > "$TMP"
chown root:wheel "$TMP"
chmod 644 "$TMP"
chmod -N "$TMP" 2>/dev/null || true

[ "$(wc -c < "$TMP")" -le 262144 ] || die "$SRC is larger than 256 KB; that is not an allowlist."
# plutil reads JSON and refuses anything that is not; the companion checks the shape again.
plutil -convert xml1 -o /dev/null "$TMP" >/dev/null 2>&1 || die "$SRC is not valid JSON."

echo "This is what will be installed as $DEST:"
echo "----------------------------------------------------------------"
cat "$TMP"
echo
echo "----------------------------------------------------------------"
if [ "$YES" != "--yes" ]; then
  read -r -p "Install it? Every folder, command, app and site above becomes something eve's Bots may use on this Mac. [y/N] " answer
  case "$answer" in [yY] | [yY][eE][sS]) ;; *) die "not installed." ;; esac
fi

mv -f "$TMP" "$DEST"
trap - EXIT
chown root:wheel "$DEST"
chmod 644 "$DEST"
chmod -N "$DEST" 2>/dev/null || true

ls -lde "$DIR" "$DEST"
echo "Installed. The companion picks it up on its next poll (tail -f ~/Library/Logs/eve-bot-companion.log)."
