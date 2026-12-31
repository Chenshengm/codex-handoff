#!/usr/bin/env python3
"""Launch the bundled CLI, including with Python's isolated mode."""
import sys
from pathlib import Path

if sys.version_info < (3, 10):
    sys.exit("需要 Python 3.10 或更新版本。请在 VS Code 设置中指定 codexHandoff.pythonPath。")
sys.path.insert(0, str(Path(__file__).resolve().parent))
from codex_handoff.cli import main

if __name__ == "__main__":
    sys.exit(main())
