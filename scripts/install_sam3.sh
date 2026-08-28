#!/usr/bin/env bash
# Install SAM 3 from Meta's gated repo into the carve venv.
#
# Prereq: you've been approved on https://huggingface.co/facebook/sam3 and
# `hf auth login` is done on this machine. The weights are downloaded to
# $HF_HOME (default /data/hf_cache) on first use.
set -euo pipefail

SRC=${1:-/data/sam3-spike}
VENV=${2:-/data/carve/.venv}

if [ ! -d "$SRC" ]; then
  echo "cloning sam3 to $SRC"
  git clone https://github.com/facebookresearch/sam3.git "$SRC"
fi

# --no-deps to bypass sam3's numpy<2 pin (its other runtime deps are
# already declared in carve's pyproject and pulled in by uv sync).
"$VENV/bin/pip" install --no-deps -e "$SRC"

echo "sam3 installed into $VENV"
"$VENV/bin/python" -c "from sam3.model_builder import build_sam3_image_model; print('sam3 import OK')"
