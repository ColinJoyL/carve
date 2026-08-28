"""Dump EXR + manifest contents for verification."""
from __future__ import annotations

import json
import sys
from pathlib import Path

import OpenEXR


def main(exr_path: Path) -> None:
    f = OpenEXR.File(str(exr_path))
    parts = f.parts
    p = parts[0]
    first_channel = next(iter(p.channels.values()))
    h, w = first_channel.pixels.shape[:2]
    print(f"EXR parts: {len(parts)}")
    print(f"  size: {w} x {h}")
    print(f"  channels ({len(p.channels)}):")
    for name in sorted(p.channels.keys()):
        arr = p.channels[name].pixels
        print(
            f"    {name:32s} {arr.dtype} {arr.shape} "
            f"min={arr.min():.3f} max={arr.max():.3f}"
        )
    print()

    manifest_path = exr_path.with_suffix(".manifest.json")
    m = json.loads(manifest_path.read_text())
    print(f"manifest: {m['size']} px, {len(m['layers'])} layers")
    print(f"first layer: {m['layers'][0]}")
    print(f"last layer:  {m['layers'][-1]}")


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else Path("sample_inputs/_test_out/objectid.exr"))
