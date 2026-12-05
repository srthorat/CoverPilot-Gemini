import asyncio

import pytest

from coverpilot.livekit_guard import (
    ClientLimiter,
    RateLimited,
    client_key,
    join_deadline_from_env,
    run_until_done_or_unjoined,
)


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


def test_client_key_prefers_first_forwarded_entry():
    assert client_key({"x-forwarded-for": "203.0.113.9, 10.0.0.1"}, "172.18.0.5") == "203.0.113.9"
    assert client_key({}, "172.18.0.5") == "172.18.0.5"
    assert client_key({}, None) == "unknown"


def test_limiter_caps_concurrent_sessions_per_client():
    lim = ClientLimiter(per_minute=100, max_concurrent=2, now=Clock())
    lim.admit("a", "s1")
    lim.admit("a", "s2")
    with pytest.raises(RateLimited):
        lim.admit("a", "s3")
    lim.admit("b", "s1")  # another client is unaffected
    lim.release("a", "s1")
    lim.admit("a", "s3")  # a slot came back


def test_limiter_caps_rate_per_minute_and_recovers():
    clock = Clock()
    lim = ClientLimiter(per_minute=3, max_concurrent=100, now=clock)
    for i in range(3):
        lim.admit("a", f"s{i}")
        lim.release("a", f"s{i}")
    with pytest.raises(RateLimited) as err:
        lim.admit("a", "s3")
    assert 1 <= err.value.retry_after <= 61
    clock.t += 61
    lim.admit("a", "s3")


def test_limiter_env_defaults_and_overrides():
    assert ClientLimiter.from_env({}).per_minute == 6
    lim = ClientLimiter.from_env({"LIVEKIT_CONNECT_PER_MIN": "2", "LIVEKIT_CONNECT_MAX_PER_CLIENT": "1"})
    assert (lim.per_minute, lim.max_concurrent) == (2, 1)
    assert ClientLimiter.from_env({"LIVEKIT_CONNECT_PER_MIN": "junk"}).per_minute == 6
    assert join_deadline_from_env({}) == 30.0
    assert join_deadline_from_env({"LIVEKIT_JOIN_DEADLINE_S": "12"}) == 12.0


def test_unjoined_session_is_cancelled_at_the_deadline():
    cancelled = []

    async def bot():
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.append(True)
            raise

    async def run():
        return await run_until_done_or_unjoined(bot(), asyncio.Event(), 0.05)

    assert asyncio.run(run()) == "no_join"
    assert cancelled == [True]


def test_joined_session_is_left_alone_until_it_finishes():
    async def run():
        joined = asyncio.Event()

        async def bot():
            await asyncio.sleep(0.05)
            return "finished"

        async def join_soon():
            await asyncio.sleep(0.01)
            joined.set()

        asyncio.get_running_loop().create_task(join_soon())
        return await run_until_done_or_unjoined(bot(), joined, 0.03)  # joined at 0.01, deadline 0.03

    assert asyncio.run(run()) == "done"


def test_a_crash_in_the_bot_propagates():
    async def bot():
        raise RuntimeError("vertex credentials rejected")

    async def run():
        joined = asyncio.Event()
        joined.set()
        await run_until_done_or_unjoined(bot(), joined, 5)

    with pytest.raises(RuntimeError, match="credentials"):
        asyncio.run(run())


def test_outer_cancellation_is_not_mistaken_for_a_missed_join():
    async def run():
        async def bot():
            await asyncio.sleep(60)

        t = asyncio.get_running_loop().create_task(run_until_done_or_unjoined(bot(), asyncio.Event(), 30))
        await asyncio.sleep(0.01)
        t.cancel()
        with pytest.raises(asyncio.CancelledError):
            await t

    asyncio.run(run())
