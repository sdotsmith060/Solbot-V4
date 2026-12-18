"""Read-only historical CPMM fixture validation against the mainnet RPC.

No signer, no wallet access, no transaction submission. The RPC call is
restricted to getTransaction and the expected known historical creation.
"""
import importlib.util
import json
import os
from pathlib import Path
import urllib.request
from urllib.parse import urlparse

SIGNATURE = "NCZmfuWzLTDUzdpraQbyoizAR2emwtJepM75xjNboGuGT9Ynpf7rFZLEjfTFb7Zx1WQx1nSYGxpR9jg4V9SA41W"
EXPECTED_POOL = "EAqrN4FAYuK7GK8n69uwx3d8mLzRmsLN9GMm2sMDyrPo"
EXPECTED_MINT = "8GTcgY7pN7Wm9tk8rMobsk6AX2GLWbdUgWkL4NtWPkDC"
EXPECTED_SLOT = 483149187


def load_detector():
    # Offline parser import only; this process never opens a Yellowstone stream.
    os.environ["PUBLICNODE_TOKEN"] = "OfflineFixtureOnly"
    file = Path(__file__).with_name("raydium-cpmm-live-signal-2026-12-18.py")
    spec = importlib.util.spec_from_file_location("cpmm_decoder", file)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def rpc_transaction(endpoint):
    url = urlparse(endpoint)
    if url.scheme != "https" or url.hostname != "mainnet.helius-rpc.com" or url.username or url.password or url.port not in (None, 443):
        raise ValueError("EXPECTED_HELIUS_MAINNET_HTTPS")
    payload = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "getTransaction", "params": [
        SIGNATURE, {"encoding": "json", "commitment": "finalized", "maxSupportedTransactionVersion": 0}
    ]}).encode()
    request = urllib.request.Request(endpoint, payload, {"Content-Type": "application/json"})
    # Redirects are not needed and must not move the provider credential.
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=12) as response:
            body = json.load(response)
    except Exception:
        raise RuntimeError("READ_ONLY_FIXTURE_RPC_FAILED") from None
    if body.get("error") or not isinstance(body.get("result"), dict):
        raise RuntimeError("FINALIZED_CREATION_NOT_AVAILABLE")
    return body["result"]


def encode_transaction(tx, p):
    """Re-encode actual RPC compiled instructions as Yellowstone-shaped fields.

    This verifies instruction layout against chain data, not the live wire transport.
    """
    if tx["meta"]["err"] is not None or tx["slot"] != EXPECTED_SLOT:
        raise ValueError("WRONG_OR_FAILED_FINALIZED_CREATION")
    transaction = tx["transaction"]
    if transaction["signatures"][0] != SIGNATURE:
        raise ValueError("SIGNATURE_MISMATCH")
    def ix(item):
        return (p.field(1, item["programIdIndex"]) + p.field(2, bytes(item["accounts"]))
                + p.field(3, p.b58decode(item["data"])))
    msg = transaction["message"]
    encoded = b"".join(p.field(2, p.b58decode(k)) for k in msg["accountKeys"])
    encoded += b"".join(p.field(4, ix(item)) for item in msg["instructions"])
    meta = b""
    for group in tx["meta"].get("innerInstructions") or []:
        meta += p.field(5, p.field(1, group["index"]) + b"".join(p.field(2, ix(item)) for item in group["instructions"]))
    loaded = tx["meta"].get("loadedAddresses") or {}
    for field, name in ((12, "writable"), (13, "readonly")):
        meta += b"".join(p.field(field, p.b58decode(key)) for key in loaded.get(name, []))
    info = p.field(1, p.b58decode(SIGNATURE)) + p.field(3, p.field(2, encoded)) + p.field(4, meta)
    return p.field(4, p.field(1, info) + p.field(2, tx["slot"]))


def main():
    detector = load_detector()
    tx = rpc_transaction(os.environ["RPC_URL"])
    events = detector.parse_new(encode_transaction(tx, detector.p))
    matched = [e for e in events if e["pool"] == EXPECTED_POOL and e["baseMint"] == EXPECTED_MINT
               and e["slot"] == EXPECTED_SLOT and e["signature"] == SIGNATURE]
    if len(matched) != 1:
        raise SystemExit("FINALIZED_CREATION_DECODER_NOT_VERIFIED")
    print("CPMM_HISTORICAL_FINALIZED_FIXTURE=" + json.dumps({
        "matched": True, "slot": EXPECTED_SLOT, "pool": EXPECTED_POOL,
        "source": "finalized getTransaction, re-encoded compiled instructions",
        "events": len(events), "rpcCalls": 1, "broadcasts": 0
    }), flush=True)


if __name__ == "__main__":
    main()
