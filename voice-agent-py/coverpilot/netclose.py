"""Close a dead peer's sockets off the event loop.

When a browser peer disappears mid-reply, aiortc closes the ICE UDP sockets as part of the connection-lost path. On this
Mac (seven endpoint-security network extensions: Defender, GlobalProtect, Netskope, CrowdStrike, BeyondTrust, Workspace
ONE) the kernel `close(2)` of a UDP socket that carried a flow blocks for about a second per socket while the content
filter settles the flow; a native sample of the agent showed 716 of 2165 samples inside `__close_nocancel` under
`uv__udp_close`. uvloop closes the socket inside a Cython callback with the GIL held, so every session on the process
stalls for two seconds at every disconnect. No way to intercept that in uvloop; with asyncio's selector loop the close
is a plain `socket.close()` in `_SelectorTransport._call_connection_lost`, which this module hands to a worker thread.

`install_offloop_socket_close()` patches the datagram transport; `event_loop_name()` says which loop uvicorn should
run (`AGENT_EVENT_LOOP=asyncio|uvloop|auto`; auto picks asyncio on macOS, uvloop elsewhere)."""

from __future__ import annotations

import os
import socket
import sys
import threading
import time
from asyncio import selector_events

from loguru import logger

_installed = False
_os_close = os.close  # patched by the tests to make a close slow


def event_loop_name() -> str:
    """The uvicorn loop implementation to run: AGENT_EVENT_LOOP, or asyncio on macOS and uvloop elsewhere."""
    name = (os.getenv("AGENT_EVENT_LOOP") or "auto").strip().lower()
    if name in ("asyncio", "uvloop"):
        return name
    return "asyncio" if sys.platform == "darwin" else "uvloop"


class _DeferredClose:
    """Stands in for the transport's socket at connection-lost time: close() detaches the file descriptor and closes it
    on a daemon thread, so the kernel's content-filter wait never blocks the event loop or the GIL."""

    def __init__(self, sock: socket.socket) -> None:
        self._sock = sock

    def close(self) -> None:
        try:
            fd = self._sock.detach()
        except OSError:
            return
        if fd < 0:
            return

        def run() -> None:
            t = time.perf_counter()
            try:
                _os_close(fd)
            except OSError:
                pass
            took = time.perf_counter() - t
            if took > 0.2:
                logger.debug(f"[net] closing a UDP socket took {took:.2f}s (off the loop)")

        threading.Thread(target=run, name="udp-close", daemon=True).start()

    def __getattr__(self, name: str):
        return getattr(self._sock, name)


def close_socket_off_loop(sock: socket.socket) -> None:
    _DeferredClose(sock).close()


def install_offloop_socket_close() -> bool:
    """Patch asyncio's datagram transport so its socket is closed off the loop. Returns False when not applicable."""
    global _installed
    if _installed:
        return True
    cls = selector_events._SelectorDatagramTransport
    original = cls._call_connection_lost

    def _call_connection_lost(self, exc):
        sock = getattr(self, "_sock", None)
        if isinstance(sock, socket.socket):
            self._sock = _DeferredClose(sock)
        return original(self, exc)

    cls._call_connection_lost = _call_connection_lost
    _installed = True
    return True
