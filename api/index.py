"""Vercel Python serverless ASGI entrypoint wrapping the BMTC FastAPI app."""

from __future__ import annotations

import sys
from pathlib import Path

_ROOT = str(Path(__file__).resolve().parent.parent)
if _ROOT not in sys.path:
    sys.path.insert(0, _ROOT)

from backend.main import app  # noqa: E402

__all__ = ["app"]
