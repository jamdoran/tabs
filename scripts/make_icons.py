#!/usr/bin/env python3
"""Generate the toolbar icons (a 2x2 grid of rounded tiles) with no dependencies."""
import os
import struct
import zlib

OUT = os.path.join(os.path.dirname(__file__), "..", "icons")
BG = (47, 111, 235)      # accent blue
TILE = (255, 255, 255)


def rounded_rect_alpha(x, y, x0, y0, x1, y1, r):
    """Approximate coverage (0..1) of pixel (x, y) in a rounded rectangle, 4x4 supersampled."""
    hits = 0
    for sy in range(4):
        for sx in range(4):
            px = x + (sx + 0.5) / 4
            py = y + (sy + 0.5) / 4
            if px < x0 or px > x1 or py < y0 or py > y1:
                continue
            cx = min(max(px, x0 + r), x1 - r)
            cy = min(max(py, y0 + r), y1 - r)
            if (px - cx) ** 2 + (py - cy) ** 2 <= r * r:
                hits += 1
    return hits / 16


def make(size):
    s = size
    bg_r = s * 0.22
    pad = s * 0.2
    gap = s * 0.08
    tile = (s - 2 * pad - gap) / 2
    tile_r = tile * 0.22
    tiles = [
        (pad + c * (tile + gap), pad + r * (tile + gap)) for r in range(2) for c in range(2)
    ]

    rows = []
    for y in range(s):
        row = bytearray([0])  # filter type 0
        for x in range(s):
            a_bg = rounded_rect_alpha(x, y, 0, 0, s, s, bg_r)
            a_tile = max(
                rounded_rect_alpha(x, y, tx, ty, tx + tile, ty + tile, tile_r) for tx, ty in tiles
            )
            r, g, b = (round(BG[i] * (1 - a_tile) + TILE[i] * a_tile) for i in range(3))
            row += bytes((r, g, b, round(255 * a_bg)))
        rows.append(bytes(row))

    def chunk(kind, data):
        c = struct.pack(">I", len(data)) + kind + data
        return c + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", s, s, 8, 6, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(b"".join(rows), 9))
    png += chunk(b"IEND", b"")
    return png


if __name__ == "__main__":
    os.makedirs(OUT, exist_ok=True)
    for size in (16, 32, 48, 128):
        with open(os.path.join(OUT, f"icon{size}.png"), "wb") as f:
            f.write(make(size))
        print(f"icons/icon{size}.png")
