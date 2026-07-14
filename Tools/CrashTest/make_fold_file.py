#!/usr/bin/env python3
"""Generate a large, deeply-foldable Swift file for manually exercising the editor's crash fixes:
folding (load-ordering), tree-sitter async highlighting (large document), and bracket emphasis.
Regenerate with:  python3 Tools/CrashTest/make_fold_file.py [output.swift] [blocks]
"""
import sys

TARGET = sys.argv[1] if len(sys.argv) > 1 else "fold_crash_repro.swift"
BLOCKS = int(sys.argv[2]) if len(sys.argv) > 2 else 28000  # ~252k lines / ~4.2 MB


def block(n: int) -> str:
    return (
        f"func generated_{n}() {{\n"
        f"    if condition_{n} {{\n"
        f"        while loop_{n} {{\n"
        f"            do {{\n"
        f"                perform_{n}()\n"
        f"            }}\n"
        f"        }}\n"
        f"    }}\n"
        f"}}\n"
    )


with open(TARGET, "w") as f:
    for n in range(BLOCKS):
        f.write(block(n))

print(f"wrote {TARGET}: {BLOCKS} blocks, {BLOCKS * 9} lines")
