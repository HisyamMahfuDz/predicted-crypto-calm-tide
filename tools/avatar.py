"""Draw the Calm Tide Crypto avatar (512x512 PNG, stdlib only).

Deep-sea gradient, three sine tide lines, and a pale moon disc — the same
calm, layered idea as the strategy: small waves, no single big bet.
Writes avatar.png next to the repository root.
"""
import math
import struct
import zlib
from pathlib import Path

SIZE = 512


def chunk(tag, data):
    body = tag + data
    return struct.pack(">I", len(data)) + body + struct.pack(">I", zlib.crc32(body) & 0xFFFFFFFF)


def pixel(x, y):
    # Vertical gradient from deep navy to teal.
    t = y / SIZE
    r = int(8 + 10 * t)
    g = int(32 + 70 * t)
    b = int(64 + 80 * t)
    # Moon disc, upper right.
    if (x - 372) ** 2 + (y - 118) ** 2 < 52 ** 2:
        return (240, 244, 230)
    # Three tide lines with soft glow.
    for i, (base, amp, phase, colour) in enumerate(
        [
            (300, 26, 0.0, (94, 234, 212)),
            (356, 32, 1.4, (45, 212, 191)),
            (416, 38, 2.8, (20, 184, 166)),
        ]
    ):
        wave = base + amp * math.sin((x / SIZE) * math.tau * 1.6 + phase)
        dist = abs(y - wave)
        if dist < 7:
            return colour
        if dist < 16:
            blend = 0.35
            r = int(r * (1 - blend) + colour[0] * blend)
            g = int(g * (1 - blend) + colour[1] * blend)
            b = int(b * (1 - blend) + colour[2] * blend)
    return (r, g, b)


def main():
    rows = []
    for y in range(SIZE):
        row = bytearray([0])
        for x in range(SIZE):
            row.extend(pixel(x, y))
        rows.append(bytes(row))
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", SIZE, SIZE, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(b"".join(rows), 9))
    png += chunk(b"IEND", b"")
    out = Path(__file__).resolve().parent.parent / "avatar.png"
    out.write_bytes(png)
    print(out, len(png))


if __name__ == "__main__":
    main()
