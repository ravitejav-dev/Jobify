#!/usr/bin/env python3
"""Fail on syntax errors and undefined global names in backend Python files."""
from __future__ import annotations

import builtins
import re
import subprocess
import symtable
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MODULE_NAMES = {"__file__", "__name__", "__doc__", "__package__", "__spec__", "__loader__", "__annotations__"}


def undefined_names(path: Path) -> list[str]:
    source = path.read_text(encoding="utf-8")
    module = symtable.symtable(source, str(path), "exec")
    defined = {s.get_name() for s in module.get_symbols() if s.is_assigned() or s.is_imported() or s.is_namespace()}
    known = defined | set(dir(builtins)) | MODULE_NAMES
    found: set[str] = set()

    def visit(table: symtable.SymbolTable) -> None:
        for symbol in table.get_symbols():
            if symbol.is_referenced() and symbol.is_global() and symbol.get_name() not in known:
                found.add(symbol.get_name())
        for child in table.get_children():
            visit(child)

    visit(module)
    return sorted(found)


EMPTY_CATCH = re.compile(r"catch\s*(?:\([^)]*\))?\s*\{\s*\}|\.catch\(\(\s*\w*\s*\)\s*=>\s*\{\s*\}\)")


def empty_catches() -> list[str]:
    found = []
    for path in sorted((ROOT / "extension").rglob("*.js")):
        count = len(EMPTY_CATCH.findall(path.read_text(encoding="utf-8")))
        if count:
            found.append(f"{path.relative_to(ROOT)}: {count} empty catch block(s)")
    return found


def main() -> int:
    tracked = subprocess.run(["git", "ls-files", "*.py"], cwd=ROOT, capture_output=True, text=True, check=True)
    failures = 0
    for rel in tracked.stdout.split():
        try:
            names = undefined_names(ROOT / rel)
        except SyntaxError as err:
            print(f"{rel}: syntax error: {err}")
            failures += 1
            continue
        for name in names:
            print(f"{rel}: undefined name: {name}")
            failures += 1
    js_files = subprocess.run(["git", "ls-files", "extension/*.js", "backend/web/*.js", "backend/*.mjs"], cwd=ROOT, capture_output=True, text=True, check=True).stdout.split()
    for rel in js_files:
        result = subprocess.run(["node", "--check", rel], cwd=ROOT, capture_output=True, text=True)
        if result.returncode and any(msg in (result.stderr or "") for msg in ("Cannot use import statement", "Unexpected token 'export'")):
            # Fallback for older Node (<23) that still needs the explicit ESM check flag.
            result = subprocess.run(["node", "--experimental-default-type=module", "--check", rel], cwd=ROOT, capture_output=True, text=True)
        if result.returncode:
            print(f"{rel}: module syntax error: {result.stderr.strip().splitlines()[-1] if result.stderr.strip() else 'unknown'}")
            failures += 1
    for line in empty_catches():
        print(line)
        failures += 1
    print(f"Static check: {failures} problem(s)")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
