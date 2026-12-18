"""Offline wire-format and feed-health regression. No transport or wallet."""
import asyncio
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import types
import unittest

ROOT = Path(__file__).resolve().parent
# A sentinel module makes any real gRPC transport unavailable to offline tests.
sys.modules["grpc"] = types.ModuleType("grpc")
os.environ["PAYMENT_AUTHORIZATION"] = "NONE_NO_BROADCAST"
os.environ["PUBLICNODE_TOKEN"] = "offlinecheck"
TMP = tempfile.TemporaryDirectory()
os.chdir(TMP.name)
spec = importlib.util.spec_from_file_location("detector", ROOT / "raydium-cpmm-live-signal-2026-12-18.py")
d = importlib.util.module_from_spec(spec)
spec.loader.exec_module(d)
p = d.p
f = p.field
KEYS = [bytes([i + 40]) * 32 for i in range(14)]
KEYS[0] = d.RAW_CPMM
KEYS[5] = d.RAW_SOL
SIG = bytes([115]) * 64

def ix(tag=d.INIT, accounts=bytes(range(1, 13)), program=0):
    return f(1, program) + f(2, accounts) + f(3, tag)

def frame(instruction=None, keys=None, slot=123, signature=SIG, failed=False,
          vote=False, inner=False, loaded=False, meta_present=True):
    keys = list(KEYS if keys is None else keys)
    instruction = ix() if instruction is None else instruction
    static = keys[:9] if loaded else keys
    msg = b"".join(f(2, k) for k in static)
    if not inner:
        msg += f(4, instruction)
    meta = f(1, b"error") if failed else b""
    if inner:
        meta += f(5, f(1, 0) + f(2, instruction))
    if loaded:
        meta += b"".join(f(12, k) for k in keys[9:12])
        meta += b"".join(f(13, k) for k in keys[12:])
    info = f(1, signature) + f(2, int(vote)) + f(3, f(2, msg))
    if meta_present:
        info += f(4, meta)
    return f(4, f(1, info) + f(2, slot))

class StreamEnded(Exception):
    pass

class FakeCall:
    def __init__(self, frames):
        self.frames = iter(frames)
    async def write(self, _):
        pass
    def __aiter__(self):
        return self
    async def __anext__(self):
        try:
            return next(self.frames)
        except StopIteration:
            raise StreamEnded()
    def cancel(self):
        pass

class FakeChannel:
    def __init__(self, frames):
        self.frames = frames
    async def __aenter__(self):
        return self
    async def __aexit__(self, *_):
        pass
    def stream_stream(self, *_, **__):
        return lambda **_: FakeCall(self.frames)

def feed(frames, expect_exit):
    d.grpc.aio = types.SimpleNamespace(
        secure_channel=lambda *_, **__: FakeChannel(frames),
        AioRpcError=StreamEnded,
    )
    d.grpc.ssl_channel_credentials = lambda: None
    os.environ["MAX_SIGNAL_SECONDS"] = "3"
    captured = io.StringIO()
    exit_error = None
    with contextlib.redirect_stdout(captured):
        try:
            asyncio.run(d.main())
        except SystemExit as exc:
            exit_error = str(exc)
    assert bool(exit_error) == expect_exit, captured.getvalue()
    line = next(x for x in captured.getvalue().splitlines() if x.startswith("CPMM_SIGNAL_COLLECTION_END="))
    return json.loads(line.split("=", 1)[1])

class Regression(unittest.TestCase):
    def test_sol_order_and_vaults(self):
        for reverse in (False, True):
            keys = list(KEYS)
            if reverse:
                keys[5], keys[6] = keys[6], keys[5]
            event, = d.parse_new(frame(keys=keys))
            self.assertEqual(event["slot"], 123)
            self.assertEqual(event["baseMint"], p.b58(keys[5 if reverse else 6]))
            self.assertEqual(event["solVault"], p.b58(keys[12 if reverse else 11]))
    def test_inner_and_lookup_keys(self):
        for inner, loaded in ((True, False), (False, True), (True, True)):
            self.assertEqual(len(d.parse_new(frame(inner=inner, loaded=loaded))), 1)
    def test_reject_invalid(self):
        cases = [
            frame(failed=True), frame(vote=True), frame(meta_present=False),
            frame(signature=b"bad"), frame(instruction=ix(program=1)),
            frame(instruction=ix(tag=b"not_init")),
            frame(keys=[bytes([i+40])*32 if i==5 else k for i,k in enumerate(KEYS)]),
            frame(instruction=ix(accounts=b"\x01")), frame(slot=0),
            b"\x22\x05\x01", f(6, b""),
        ]
        for i, case in enumerate(cases):
            with self.subTest(case=i):
                self.assertEqual(d.parse_new(case), [])
    def test_ping_only_fails_closed(self):
        result = feed([f(6,b"")], True)
        self.assertGreater(result["pingUpdates"], 0)
        self.assertEqual(result["transactionUpdates"], 0)
    def test_healthy_feed_no_launch_is_distinct(self):
        result = feed([frame(instruction=ix(tag=b"not_init"))], False)
        self.assertGreater(result["transactionUpdates"], 0)
        self.assertEqual(result["observed"], 0)
    def test_malformed_frame_recovery_and_deduplication(self):
        result = feed([b"\x22\x05\x01", f(6,b""), frame(), frame()], False)
        self.assertGreater(result["malformedUpdates"], 0)
        self.assertGreater(result["transactionUpdates"], 0)
        self.assertEqual(result["observed"], 1)

if __name__ == "__main__":
    unittest.main(verbosity=2)
