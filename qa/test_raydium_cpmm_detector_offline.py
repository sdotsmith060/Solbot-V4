"""Offline QA for the Raydium CPMM Yellowstone detector, no network or signer.

These are synthetic wire-level protobuf fixtures, not captured chain transactions.
Run: python -m unittest discover -s qa -p test_raydium_cpmm_detector_offline.py -v
"""
import asyncio
from contextlib import redirect_stdout
import importlib.util
import io
import json
import os
from pathlib import Path
import random
import sys
import tempfile
import types
import unittest
import raydium_cpmm_finalized_fixture as historical
from unittest.mock import patch

# The decoder currently imports grpc and checks env variables at import time.
# A stub makes it impossible for this suite to open a gRPC connection.
HERE = Path(__file__).resolve().parent
with tempfile.TemporaryDirectory() as tmp, patch.dict(sys.modules, {"grpc": types.ModuleType("grpc")}), patch.dict(
    os.environ, {"PUBLICNODE_TOKEN": "OfflineFixtureOnly", "PAYMENT_AUTHORIZATION": "NONE_NO_BROADCAST"}, clear=True
):
    old = Path.cwd()
    try:
        os.chdir(tmp)
        spec = importlib.util.spec_from_file_location("cpmm_detector", HERE / "raydium-cpmm-live-signal-2026-12-18.py")
        detector = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(detector)
    finally:
        os.chdir(old)

p = detector.p
SLOT = 483149187
SIG = bytes(range(64))


def fixture(*, sol_first=False, permission=False, inner=False, lookup=False, data=None,
            mutate_keys=None, mutate_accounts=None, program_index=0, signature=SIG,
            slot=SLOT, vote=False, failed=False, missing_meta=False, duplicate=False):
    """Build an entire synthetic Geyser SubscribeUpdate, with known positions."""
    shift = int(permission)
    keys = [bytes([i + 20]) * 32 for i in range(24)]
    keys[0] = detector.RAW_CPMM
    sol_idx = (5 if sol_first else 6) + shift
    keys[sol_idx] = detector.RAW_SOL
    accounts = list(range(1, 21))
    if mutate_keys:
        mutate_keys(keys)
    if mutate_accounts:
        mutate_accounts(accounts)
    tag = detector.PERMISSION if permission else detector.INIT
    # Standard initialize fixture includes three u64 arguments. Permission
    # variant is a synthetic layout probe, not a verified on-chain fixture.
    if data is None:
        data = tag + b"\x01" * 24
    ix = p.field(1, program_index) + p.field(2, bytes(accounts)) + p.field(3, data)
    static = keys[:9] if lookup else keys
    msg = b"".join(p.field(2, key) for key in static)
    if not inner:
        msg += p.field(4, ix) * (2 if duplicate else 1)
    meta = p.field(1, b"failed") if failed else b""
    if inner:
        meta += p.field(5, p.field(1, 0) + p.field(2, ix) * (2 if duplicate else 1))
    if lookup:
        meta += b"".join(p.field(12, key) for key in keys[9:17])
        meta += b"".join(p.field(13, key) for key in keys[17:])
    info = p.field(1, signature) + p.field(2, int(vote)) + p.field(3, p.field(2, msg))
    if not missing_meta:
        info += p.field(4, meta)
    return p.field(4, p.field(1, info) + p.field(2, slot)), keys


class WireRegression(unittest.TestCase):
    def test_valid_matrix(self):
        for sol_first in (False, True):
            for permission in (False, True):
                for inner in (False, True):
                    for lookup in (False, True):
                        with self.subTest(sol_first=sol_first, permission=permission, inner=inner, lookup=lookup):
                            raw, keys = fixture(sol_first=sol_first, permission=permission, inner=inner, lookup=lookup)
                            shift = int(permission)
                            events = detector.parse_new(raw)
                            self.assertEqual(len(events), 1)
                            e = events[0]
                            self.assertEqual(e["pool"], p.b58(keys[4 + shift]))
                            self.assertEqual(e["baseMint"], p.b58(keys[(6 if sol_first else 5) + shift]))
                            self.assertEqual(e["solVault"], p.b58(keys[(11 if sol_first else 12) + shift]))
                            self.assertEqual(e["baseVault"], p.b58(keys[(12 if sol_first else 11) + shift]))
                            self.assertEqual(e["creatorOrPayer"], p.b58(keys[1 + shift]))
                            self.assertEqual(e["slot"], SLOT)
                            self.assertEqual(e["signature"], p.b58(SIG))

    def test_non_initialization(self):
        for name in ("swap_base_input", "swap_base_output", "deposit", "withdraw"):
            with self.subTest(name=name):
                raw, _ = fixture(data=p.disc(name) + bytes(24))
                self.assertEqual(detector.parse_new(raw), [])

    def test_rejected_transaction_matrix(self):
        cases = {
            "vote": {"vote": True},
            "failed": {"failed": True},
            "missing metadata": {"missing_meta": True},
            "short signature": {"signature": bytes(63)},
            "zero signature": {"signature": bytes(64)},
            "slot zero": {"slot": 0},
            "wrong program": {"program_index": 1},
            "program index out of bounds": {"program_index": 255},
            "non SOL": {"mutate_keys": lambda k: k.__setitem__(6, bytes([90]) * 32)},
            "both SOL": {"mutate_keys": lambda k: k.__setitem__(5, detector.RAW_SOL)},
            "malformed pool key": {"mutate_keys": lambda k: k.__setitem__(4, b"short")},
            "malformed creator key": {"mutate_keys": lambda k: k.__setitem__(1, b"short")},
            "identical vaults": {"mutate_keys": lambda k: k.__setitem__(12, k[11])},
            "zero pool key": {"mutate_keys": lambda k: k.__setitem__(4, bytes(32))},
            "missing vault index": {"mutate_accounts": lambda a: a.__setitem__(11, 255)},
            "truncated accounts": {"mutate_accounts": lambda a: a.__delitem__(slice(9, None))},
        }
        for name, kwargs in cases.items():
            with self.subTest(name=name):
                raw, _ = fixture(**kwargs)
                self.assertEqual(detector.parse_new(raw), [])

    def test_duplicate_instruction(self):
        for inner in (False, True):
            raw, _ = fixture(duplicate=True, inner=inner)
            self.assertEqual(len(detector.parse_new(raw)), 1)

    def test_control_messages_not_pools(self):
        for raw in (b"", p.field(6, b""), p.field(9, b""), p.field(2, b"")):
            self.assertEqual(detector.parse_new(raw), [])

    def test_truncated_and_wrong_wire_types(self):
        raw, _ = fixture()
        for malformed in (b"\x80", b"\x00", p.field(4, 7), p.field(4, b"\x80"), raw[:-1], raw[:-9]):
            with self.subTest(raw=malformed[:12].hex()):
                self.assertEqual(detector.parse_new(malformed), [])

    def test_seeded_invalid_frames(self):
        rng = random.Random(20261218)
        for i in range(2000):
            raw = b"\x80" + rng.randbytes(rng.randint(0, 80)) + b"\x80"
            with self.subTest(i=i):
                self.assertEqual(detector.parse_new(raw), [])

    def test_mixed_replay_10000(self):
        good, _ = fixture(lookup=True, inner=True)
        other, _ = fixture(data=p.disc("swap_base_input") + bytes(24))
        failed, _ = fixture(failed=True)
        frames = [good, other, failed, p.field(6, b"")] * 2500
        rng = random.Random(20261218)
        rng.shuffle(frames)
        self.assertEqual(sum(len(detector.parse_new(raw)) for raw in frames), 2500)


class HistoricalAdapterRegression(unittest.TestCase):
    def test_rpc_compiled_instruction_adapter(self):
        _, raw_keys = fixture(lookup=True, inner=True)
        raw_keys[4] = p.b58decode(historical.EXPECTED_POOL)
        raw_keys[5] = p.b58decode(historical.EXPECTED_MINT)
        compiled = {"programIdIndex": 0, "accounts": list(range(1, 21)),
                    "data": p.b58(detector.INIT + bytes(24))}
        tx = {"slot": historical.EXPECTED_SLOT, "transaction": {
            "signatures": [historical.SIGNATURE], "message": {
                "accountKeys": [p.b58(k) for k in raw_keys[:9]], "instructions": []
            }}, "meta": {"err": None, "innerInstructions": [{"index": 0, "instructions": [compiled]}],
                "loadedAddresses": {"writable": [p.b58(k) for k in raw_keys[9:17]],
                                    "readonly": [p.b58(k) for k in raw_keys[17:]]}}}
        result = detector.parse_new(historical.encode_transaction(tx, p))
        self.assertEqual(len(result), 1)
        self.assertEqual(result[0]["pool"], historical.EXPECTED_POOL)
        self.assertEqual(result[0]["baseMint"], historical.EXPECTED_MINT)
        self.assertEqual(result[0]["signature"], historical.SIGNATURE)
        tx["meta"]["err"] = {"InstructionError": [0, "Custom"]}
        with self.assertRaisesRegex(ValueError, "WRONG_OR_FAILED"):
            historical.encode_transaction(tx, p)

    def test_live_runner_requires_read_only_mode(self):
        with patch.dict(os.environ, {"PAYMENT_AUTHORIZATION": "UNSAFE", "DRY_RUN": "false"}, clear=True):
            with self.assertRaisesRegex(SystemExit, "READ_ONLY_MODE_REQUIRED"):
                asyncio.run(detector.main())


class FakeRpcError(Exception):
    def code(self):
        return types.SimpleNamespace(name="UNAVAILABLE")


class FakeCall:
    def __init__(self, frames):
        self.frames = frames
        self.writes = []
        self.cancelled = False

    async def write(self, val):
        self.writes.append(val)

    async def __aiter__(self):
        for frame in self.frames:
            yield frame
        raise FakeRpcError()

    def cancel(self):
        self.cancelled = True


class FakeChannel:
    def __init__(self, call):
        self.call = call

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        return False

    def stream_stream(self, *args, **kwargs):
        return lambda **kw: self.call


class StreamRegression(unittest.TestCase):
    def run_fake_stream(self, frames, expect_exit=False):
        calls = []
        def channel(*args, **kwargs):
            call = FakeCall(frames)
            calls.append(call)
            return FakeChannel(call)

        async def no_sleep(_):
            pass

        fake_grpc = types.SimpleNamespace(
            aio=types.SimpleNamespace(secure_channel=channel, AioRpcError=FakeRpcError),
            ssl_channel_credentials=lambda: None,
        )
        output = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp:
            ledger = Path(tmp) / "signals.jsonl"
            with patch.object(detector, "grpc", fake_grpc), patch.object(detector, "LEDGER", ledger), patch.object(
                detector.asyncio, "sleep", no_sleep
            ), patch.dict(os.environ, {"PUBLICNODE_TOKEN": "OfflineFixtureOnly", "MAX_SIGNAL_SECONDS": "3", "PAYMENT_AUTHORIZATION": "NONE_NO_BROADCAST", "DRY_RUN": "true"}, clear=True), redirect_stdout(output):
                if expect_exit:
                    with self.assertRaisesRegex(SystemExit, "NO_TRANSACTION_UPDATES"):
                        asyncio.run(detector.main())
                else:
                    asyncio.run(detector.main())
            rows = [json.loads(x) for x in ledger.read_text().splitlines()] if ledger.exists() else []
        summary_line = next(x for x in output.getvalue().splitlines() if x.startswith("CPMM_SIGNAL_COLLECTION_END="))
        summary = json.loads(summary_line.split("=", 1)[1])
        self.assertEqual(len(calls), 3)
        self.assertTrue(all(c.cancelled for c in calls))
        self.assertEqual(summary["broadcasts"], 0)
        self.assertFalse(summary["finalizedGroundTruthVerified"])
        return summary, rows, calls

    def test_ping_only_is_not_transaction_evidence(self):
        result, rows, calls = self.run_fake_stream([p.field(6, b"")], expect_exit=True)
        self.assertEqual(result["receivedStreamUpdates"], 3)
        self.assertEqual(result["controlUpdates"], 3)
        self.assertEqual(result["transactionUpdates"], 0)
        self.assertEqual(result["evidenceStatus"], "NO_TRANSACTION_STREAM_EVIDENCE")
        self.assertEqual(rows, [])
        self.assertTrue(all(len(c.writes) == 2 for c in calls)) # subscribe + pong

    def test_tx_only_is_not_pool_evidence(self):
        other, _ = fixture(data=p.disc("swap_base_input") + bytes(24))
        result, rows, _ = self.run_fake_stream([other])
        self.assertEqual(result["transactionUpdates"], 3)
        self.assertEqual(result["observed"], 0)
        self.assertEqual(result["evidenceStatus"], "TRANSACTION_STREAM_ONLY")
        self.assertEqual(rows, [])

    def test_reconnect_dedup_malformed_and_error_counts(self):
        good, _ = fixture()
        result, rows, _ = self.run_fake_stream([good, b"\x80", p.field(6, b"")])
        self.assertEqual(result["observed"], 1)
        self.assertEqual(result["transactionUpdates"], 3)
        self.assertEqual(result["duplicatePools"], 2)
        self.assertEqual(result["malformedUpdates"], 3)
        self.assertEqual(result["grpcErrorCodes"], {"UNAVAILABLE": 3})
        self.assertEqual(result["evidenceStatus"], "PROCESSED_INITIALIZATION_OBSERVED")
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["slot"], SLOT)


if __name__ == "__main__":
    unittest.main(verbosity=2)
