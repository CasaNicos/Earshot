#!/bin/bash
# One-time set-up of the scratch directory: a virtual environment that sees the system packages
# (torch, transformers, OpenCV, Pillow, requests) and adds the three BiRefNet needs.
# Nothing is installed into the system or user Python. Models are downloaded on first use into
# $SCRATCH/hf (BiRefNet, CLIP ViT-B/32, OWLv2, SAM; about 2.5 GB).
set -e
SCRATCH="${EARSHOT_PHOTO_SCRATCH:-/tmp/claude-1000/s/477125637294/scratchpad/photos}"
mkdir -p "$SCRATCH"
if [ ! -x "$SCRATCH/venv/bin/python" ]; then
  python3 -m venv --without-pip --system-site-packages "$SCRATCH/venv"
  python3 -m pip --python "$SCRATCH/venv/bin/python" install -q timm kornia einops
fi
echo "ready: $SCRATCH/venv"
