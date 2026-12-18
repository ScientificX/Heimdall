"""Lazy ONNX session management with idle unload for CPU-only hosts."""
from __future__ import annotations

import gc
import os
import threading
import time
from typing import Any, Optional

from .config import _read_global_enrichment_config


class OnnxSessionManager:
    """Thread-safe lazy ONNX session loader with automatic idle eviction for CPU hosts."""

    def __init__(self, model_name: Optional[str] = None, idle_unload_sec: Optional[float] = None):
        cfg = _read_global_enrichment_config()
        cfg_model = str(cfg.get("onnxModel") or "").strip()
        cfg_unload = cfg.get("onnxIdleUnloadSec")
        self.model_name = (
            model_name
            or os.getenv("REMBG_MODEL")
            or cfg_model
            or "isnet-general-use"
        )
        if idle_unload_sec is not None:
            self.idle_unload_sec = float(idle_unload_sec)
        elif os.getenv("ONNX_IDLE_UNLOAD_SEC"):
            try:
                self.idle_unload_sec = float(os.getenv("ONNX_IDLE_UNLOAD_SEC", "180"))
            except ValueError:
                self.idle_unload_sec = 180.0
        elif isinstance(cfg_unload, (int, float)) and not isinstance(cfg_unload, bool) and cfg_unload > 0:
            self.idle_unload_sec = float(cfg_unload)
        else:
            self.idle_unload_sec = 180.0
        self._lock = threading.Lock()
        self._session: Any = None
        self._last_used_mono: Optional[float] = None
        self._stop_event = threading.Event()
        self._reaper_thread: Optional[threading.Thread] = None

    @staticmethod
    def is_disabled() -> bool:
        return os.getenv("DISABLE_ONNX", "").strip().lower() in ("1", "true", "yes")

    def _ensure_reaper_started(self) -> None:
        if self._reaper_thread is not None and self._reaper_thread.is_alive():
            return
        if self.idle_unload_sec <= 0:
            return
        interval = min(15.0, max(0.05, self.idle_unload_sec / 3.0))

        def _reap_loop() -> None:
            while not self._stop_event.wait(interval):
                self.reap_if_idle()

        t = threading.Thread(target=_reap_loop, daemon=True, name="heimdall-onnx-reaper")
        t.start()
        self._reaper_thread = t

    def reap_if_idle(self) -> bool:
        if self.idle_unload_sec <= 0:
            return False
        with self._lock:
            if self._session is None or self._last_used_mono is None:
                return False
            elapsed = time.monotonic() - self._last_used_mono
            if elapsed >= self.idle_unload_sec:
                self._session = None
                self._last_used_mono = None
                gc.collect()
                return True
            return False

    def get_session(self) -> Any:
        if self.is_disabled():
            return None
        with self._lock:
            if self._session is None:
                try:
                    from rembg import new_session  # type: ignore

                    self._session = new_session(
                        self.model_name,
                        providers=["CPUExecutionProvider"],
                    )
                except Exception:
                    return None
            self._last_used_mono = time.monotonic()
            self._ensure_reaper_started()
            return self._session

    def unload(self) -> bool:
        with self._lock:
            was_loaded = self._session is not None
            self._session = None
            self._last_used_mono = None
        if was_loaded:
            gc.collect()
        return was_loaded

    def status(self) -> dict[str, Any]:
        with self._lock:
            loaded = self._session is not None
            ago = (
                round(time.monotonic() - self._last_used_mono, 2)
                if loaded and self._last_used_mono is not None
                else None
            )
            return {
                "onnxEnabled": not self.is_disabled(),
                "onnxLoaded": loaded,
                "modelName": self.model_name,
                "idleUnloadSec": self.idle_unload_sec,
                "lastUsedAgoSec": ago,
            }
