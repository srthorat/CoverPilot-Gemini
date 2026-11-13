"""Event-loop stall detector (diagnostics only; on when DEBUG_LOOP_WATCHDOG=1).

A heartbeat task updates a timestamp every 50 ms. A plain thread checks it; when the loop has not ticked for
`threshold_s` it logs the main thread's current stack, which names the blocking call, and logs again when the
loop resumes with the total stall. Nothing here touches the pipeline."""

from __future__ import annotations

import asyncio
import faulthandler
import gc
import os
import shutil
import subprocess
import sys
import threading
import time
import traceback

from loguru import logger

_started = False


def start_loop_watchdog(threshold_s: float = 0.3) -> None:
    global _started
    if _started:
        return
    _started = True
    loop = asyncio.get_running_loop()
    loop_thread = threading.get_ident()
    last = {"t": time.monotonic()}

    hb_path = os.getenv("DEBUG_LOOP_HEARTBEAT")
    hb_fd = os.open(hb_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o644) if hb_path else None

    # DEBUG_LOOP_FAULTHANDLER=<file>: faulthandler's C-level timer dumps every thread's Python stack when the loop
    # fails to re-arm it within 0.5 s. It needs no GIL, so it shows the frame the loop thread is really stuck in.
    fh_path = os.getenv("DEBUG_LOOP_FAULTHANDLER")
    fh_file = open(fh_path, "a") if fh_path else None

    async def beat() -> None:
        while True:
            last["t"] = time.monotonic()
            if hb_fd is not None:
                os.pwrite(hb_fd, f"{time.time():.3f}".ljust(24).encode(), 0)  # an external sampler reads this
            if fh_file is not None:
                faulthandler.dump_traceback_later(0.5, repeat=False, file=fh_file)
            await asyncio.sleep(0.05)

    loop.create_task(beat())

    def watch() -> None:
        stalled_since: float | None = None
        while True:
            time.sleep(0.1)
            gap = time.monotonic() - last["t"]
            if gap > threshold_s and stalled_since is None:
                stalled_since = last["t"]
                frames = sys._current_frames()
                frame = frames.get(loop_thread)
                stack = "".join(traceback.format_stack(frame)) if frame else "<no frame>"
                others = []
                names = {t.ident: t.name for t in threading.enumerate()}
                for ident, f in frames.items():
                    if ident in (loop_thread, threading.get_ident()):
                        continue
                    top = traceback.extract_stack(f)[-1]
                    others.append(f"{names.get(ident, ident)}: {os.path.basename(top.filename)}:{top.lineno} {top.name}")
                logger.warning(f"[loopwatch] event loop blocked for {gap:.2f}s so far; loop thread stack:\n{stack}\nother threads: {others}")
                sample_dir = os.getenv("DEBUG_LOOP_SAMPLE_DIR")
                if sample_dir and shutil.which("sample"):
                    out = os.path.join(sample_dir, f"sample-{int(time.time())}.txt")
                    subprocess.Popen(["sample", str(os.getpid()), "1", "-mayDie", "-file", out], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                    logger.warning(f"[loopwatch] native sample started -> {out}")
            elif gap <= threshold_s and stalled_since is not None:
                logger.warning(f"[loopwatch] event loop resumed after {time.monotonic() - stalled_since:.2f}s")
                stalled_since = None

    threading.Thread(target=watch, daemon=True, name="loopwatch").start()

    # Garbage-collection timing: a full collection over a large heap holds the GIL with no Python frame on the stack.
    started: dict[int, float] = {}

    def on_gc(phase: str, info: dict) -> None:
        gen = info.get("generation", -1)
        if phase == "start":
            started[gen] = time.monotonic()
        else:
            took = time.monotonic() - started.pop(gen, time.monotonic())
            if took > 0.1:
                logger.warning(f"[loopwatch] gc generation {gen} took {took:.2f}s (collected {info.get('collected')}, uncollectable {info.get('uncollectable')})")

    gc.callbacks.append(on_gc)
    logger.info(f"[loopwatch] watching the event loop (threshold {threshold_s}s); gc counts {gc.get_count()} thresholds {gc.get_threshold()} tracked objects {len(gc.get_objects())}")
