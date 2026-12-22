#!/bin/bash
# SPDX-License-Identifier: AGPL-3.0-or-later
# Host build of pcdisplay_bridge (x86-64 Linux) for the protocol tests: device features fail
# soft, -N is the null decoder. The goggles' build is `tg dev build --only=pcdisplay`.
#
#   ./build.sh [OUTDIR]        -> OUTDIR/pcdisplay_bridge_host   (default OUTDIR: ./out)
#
# Needs gcc (HOST_CC overrides). The protobuf code is the committed one in gen/ (tg dev proto).
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$HERE/../../.."
OUT="${1:-$HERE/out}"
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
cd "$HERE"

SRCS="pcdisplay_bridge.c wire.c hwdec.c dispout.c yuv2bgra.c headtrack.c gen/eyepiece-rpc.pb.c
      $ROOT/device/lib/nanopb/pb_common.c $ROOT/device/lib/nanopb/pb_encode.c $ROOT/device/lib/nanopb/pb_decode.c"
# -DTG_HOST: -Z looks for the hub below $TG_ROOT
"${HOST_CC:-gcc}" -O2 -Wall -Wextra -Wno-unused-parameter -std=gnu11 -DTG_HOST -g \
  -I"$HERE" -I"$HERE/gen" -I"$ROOT/device/lib/nanopb" -I"$ROOT/device/sdk" \
  -o "$OUT/pcdisplay_bridge_host" $SRCS -ldl -lm -lpthread
echo "built $OUT/pcdisplay_bridge_host"
