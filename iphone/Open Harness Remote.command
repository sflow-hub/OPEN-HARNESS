#!/bin/sh
# Both executables ship beside this launcher.
set -eu
bundle=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
state=${OPEN_HARNESS_STATE_DIR:-}
if [ -z "$state" ]; then
    choice=$(/usr/bin/osascript -e 'button returned of (display dialog "Open an existing native Open Harness workspace to use its agents and machines, or start a separate pilot workspace." buttons {"Cancel", "Pilot workspace", "Existing workspace"} default button "Existing workspace" cancel button "Cancel" with title "Open Harness")')
    if [ "$choice" = "Existing workspace" ]; then
        state=$(/usr/bin/osascript -e 'POSIX path of (choose folder with prompt "Select your Open Harness project folder or its state folder" with invisibles)')
        if [ -f "$state/.open-harness/state.db" ]; then state="$state/.open-harness"; fi
        if [ ! -f "$state/state.db" ]; then
            /usr/bin/osascript -e 'display alert "Open Harness workspace not found" message "Select the folder with state.db, or the project folder containing .open-harness."'
            exit 1
        fi
    else
        state="$HOME/Library/Application Support/Open Harness/Remote Pilot"
    fi
fi
exec "$bundle/open-harness" --state-dir "$state" --port "${OPEN_HARNESS_PORT:-4327}" --bind "${OPEN_HARNESS_BIND:-127.0.0.1}" start --open
