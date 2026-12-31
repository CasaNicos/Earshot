#!/bin/bash
# The whole pipeline, for everything or for some models only:
#
#   tools/photos/run.sh                 every line of generations.tsv that is not done yet
#   tools/photos/run.sh camry "f-150"   only entries whose "make model" (or key) contains a word
#   DEEP=2 tools/photos/run.sh tacoma   look further for photos (0 infobox photo, 1 its categories,
#                                       2 plus a Commons search, 3 plus parent/sub-categories)
#
# Stages (each can be run on its own, see the top of each file):
#   spans.py       check the year spans against the Wikipedia infoboxes      -> scratch/spans.json
#   candidates.py  find freely licensed Commons photos                       -> scratch/cands/
#   process.py     download, cut out, blur plates, put on white (needs GPU or patience) -> scratch/work/
#   publish.py     copy the best one into public/vehicles/photos, write credits.json
#   sheets.py      contact sheets to look at                                 -> scratch/sheets/
# After looking: review.py (reject / colour / plate / pick), then publish.py again.
# Paint masks: tint.py preview <key>..., look at tint.py sheet, then tint.py publish <key>...
set -e
cd "$(dirname "$0")"
SCRATCH="${EARSHOT_PHOTO_SCRATCH:-/tmp/claude-1000/s/477125637294/scratchpad/photos}"
[ -x "$SCRATCH/venv/bin/python" ] || ./setup.sh
export HF_HOME="$SCRATCH/hf" PYTORCH_CUDA_ALLOC_CONF=expandable_segments:True
python3 spans.py "$@"
python3 candidates.py --deep "${DEEP:-1}" "$@"
"$SCRATCH/venv/bin/python" process.py "$@" 2>&1 | grep -v -i "warn\|Loading weights\|malicious\|^- \|^\. Make" || true
python3 publish.py "$@"
python3 sheets.py final | tail -3
