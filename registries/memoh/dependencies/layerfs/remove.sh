# shellcheck shell=sh
# Remove every installed version of LayerFS by deleting the dependency home.
#
# The body runs inside the runner's prelude: `set -eu` is
# already active and dep_log / dep_result are provided; do not redefine them.
# MEMOH_DEP_HOME is computed by the Server per target; the lock and result file
# live outside it, and user LayerFS homes (~/.layerfs or LAYERFS_ROOT) are not
# touched, so deleting MEMOH_DEP_HOME is safe.

case "$MEMOH_DEP_HOME" in
  "" | / | */ )
    dep_log "refusing to remove suspicious MEMOH_DEP_HOME '$MEMOH_DEP_HOME'"
    exit 1
    ;;
esac

dep_log "Removing $MEMOH_DEP_ID from $MEMOH_DEP_HOME"
rm -rf "$MEMOH_DEP_HOME"
dep_result '{}'
