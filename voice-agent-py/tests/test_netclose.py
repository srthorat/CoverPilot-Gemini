import asyncio
import os
import socket
import sys
import time

import pytest

from coverpilot import netclose


def test_event_loop_name_follows_the_env_and_the_platform(monkeypatch):
    monkeypatch.delenv("AGENT_EVENT_LOOP", raising=False)
    assert netclose.event_loop_name() == ("asyncio" if sys.platform == "darwin" else "uvloop")
    monkeypatch.setenv("AGENT_EVENT_LOOP", "uvloop")
    assert netclose.event_loop_name() == "uvloop"
    monkeypatch.setenv("AGENT_EVENT_LOOP", "asyncio")
    assert netclose.event_loop_name() == "asyncio"


def test_a_slow_socket_close_does_not_block_the_loop(monkeypatch):
    """The kernel close takes 0.4 s here (patched); the transport's connection-lost path must return at once and the
    descriptor must still be closed, on a thread."""
    netclose.install_offloop_socket_close()
    closed = []
    real_close = os.close

    def slow_close(fd):
        time.sleep(0.4)
        real_close(fd)
        closed.append(fd)

    monkeypatch.setattr(netclose, "_os_close", slow_close)

    async def run():
        loop = asyncio.get_running_loop()
        lost = loop.create_future()

        class Proto(asyncio.DatagramProtocol):
            def connection_lost(self, exc):
                lost.set_result(time.perf_counter())

        transport, _ = await loop.create_datagram_endpoint(Proto, local_addr=("127.0.0.1", 0))
        fd = transport.get_extra_info("socket").fileno()
        t0 = time.perf_counter()
        transport.close()
        await asyncio.wait_for(lost, 1.0)
        # the loop was free again well before the slow close finished
        ticks = 0
        end = time.perf_counter() + 0.3
        while time.perf_counter() < end:
            await asyncio.sleep(0.01)
            ticks += 1
        return fd, ticks, time.perf_counter() - t0

    loop = asyncio.new_event_loop()
    try:
        fd, ticks, elapsed = loop.run_until_complete(run())
    finally:
        loop.close()
    assert ticks >= 15, "the loop kept ticking while the socket was being closed"
    time.sleep(0.5)
    assert closed == [fd]
    with pytest.raises(OSError):
        os.fstat(fd)
