"""Regression tests for the periodic ICE-server refresh (audit TEST-1).

On 1 Dec 2026 the refresher pushed plain dicts into pipecat's SmallWebRTCRequestHandler. Every later /api/offer then
raised TypeError("ice_servers must be either List[str] or List[RTCIceServer]") in SmallWebRTCConnection.__init__, so
no one could connect or reconnect until a restart. Nothing in the repo caught it. These tests use the real pipecat
classes, not mocks of them.
"""

import pytest
from aiortc.rtcconfiguration import RTCIceServer
from pipecat.transports.smallwebrtc.connection import SmallWebRTCConnection
from pipecat.transports.smallwebrtc.request_handler import SmallWebRTCRequestHandler

import bot

MINTED = [
    {"urls": "stun:stun.l.google.com:19302"},
    {"urls": ["turn:turn.example.test:3478?transport=udp"], "username": "u", "credential": "c"},
]


def test_pipecat_rejects_plain_dicts_which_is_the_original_outage():
    handler = SmallWebRTCRequestHandler(ice_servers=None)
    handler.update_ice_servers(MINTED)  # the old refresher's mistake: unwrapped dicts
    with pytest.raises(TypeError, match="ice_servers must be either"):
        SmallWebRTCConnection(ice_servers=handler._ice_servers)


def test_refresh_leaves_the_handler_in_a_state_the_next_offer_accepts():
    handler = SmallWebRTCRequestHandler(ice_servers=None)
    assert bot._refresh_ice_servers_once(handler, mint=lambda: MINTED) == 2
    assert all(isinstance(s, RTCIceServer) for s in handler._ice_servers)
    SmallWebRTCConnection(ice_servers=handler._ice_servers)  # what /api/offer does; must not raise


def test_a_bad_mint_keeps_the_previous_working_servers():
    good = [RTCIceServer(urls="stun:stun.l.google.com:19302")]
    handler = SmallWebRTCRequestHandler(ice_servers=good)
    with pytest.raises(TypeError):
        bot._refresh_ice_servers_once(handler, mint=lambda: [{"username": "no-urls-key"}])
    assert handler._ice_servers is good


def test_an_empty_mint_clears_to_none_rather_than_an_empty_list():
    handler = SmallWebRTCRequestHandler(ice_servers=[RTCIceServer(urls="stun:x.test:1")])
    assert bot._refresh_ice_servers_once(handler, mint=lambda: []) == 0
    assert handler._ice_servers is None


def test_mint_falls_back_to_static_turn_values_without_cloudflare(monkeypatch):
    monkeypatch.delenv("CLOUDFLARE_TURN_KEY_ID", raising=False)
    monkeypatch.delenv("CLOUDFLARE_TURN_API_TOKEN", raising=False)
    monkeypatch.setenv("TURN_URLS", "turn:relay.example.test:3478")
    monkeypatch.setenv("TURN_USERNAME", "user")
    monkeypatch.setenv("TURN_CREDENTIAL", "pass")
    servers = bot._mint_ice_servers()
    assert servers[0]["urls"].startswith("stun:")
    assert servers[-1] == {"urls": "turn:relay.example.test:3478", "username": "user", "credential": "pass"}
