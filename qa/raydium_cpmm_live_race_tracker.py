"""QA-only observed purchase timing. No signing or network calls."""
from collections import defaultdict

LAUNCH_LIMIT = 12
BUY_LIMIT = 20_000
IDENTITY = ("pool", "mint", "solVault", "baseVault")

class RaceTracker:
    """Track all buy-shaped processed frames, including before launch receipt.

    Slot/index order is distinct from receipt order. A processed frame is not
    finalized proof. All successful buy-shaped instructions count, including
    creators and non-signing CPI payers; no ownership assumptions.
    """
    def __init__(self, buy_limit=BUY_LIMIT, launch_limit=LAUNCH_LIMIT):
        self.buy_limit = buy_limit
        self.launch_limit = launch_limit
        self.launches = {}
        self.buys = defaultdict(list)
        self.seen_buys = set()
        self.dropped_buys = 0
        self.dropped_launches = 0

    def observe(self, e):
        if e["kind"] == "LAUNCH":
            key = (e["pool"], e["signature"])
            if key in self.launches:
                return
            if len(self.launches) >= self.launch_limit:
                self.dropped_launches += 1
                return
            self.launches[key] = {k: e.get(k) for k in (
                *IDENTITY, "signature", "slot", "index", "receivedNs", "epoch",
                "bank", "creationSignerKeys", "creatorOrPayer", "requestedOpenTime")}
        elif e["kind"] == "BUY":
            key = (e["pool"], e["signature"], e["slot"], e["epoch"], e.get("bank"))
            if key in self.seen_buys:
                return
            if len(self.seen_buys) >= self.buy_limit:
                self.dropped_buys += 1
                return
            self.seen_buys.add(key)
            self.buys[e["pool"]].append({k: e.get(k) for k in (
                *IDENTITY, "signature", "slot", "index", "receivedNs",
                "epoch", "bank", "payer", "payerIsSigner")})

    def summarize(self, last_epoch, end_ns):
        rows = []
        for launch in self.launches.values():
            all_buys = self.buys.get(launch["pool"], [])
            valid, conflicts = [], []
            for buy in all_buys:
                same = all(launch[k] == buy[k] for k in IDENTITY)
                # A purchase in an earlier chain slot, or earlier transaction
                # index in the launch slot, signals conflicting/incomplete evidence.
                pre_creation = buy["slot"] < launch["slot"] or (
                    buy["slot"] == launch["slot"] and
                    isinstance(launch["index"], int) and isinstance(buy["index"], int)
                    and buy["index"] < launch["index"])
                missing_bank = buy["bank"] is None or launch["bank"] is None
                bank_conflict = buy["slot"] == launch["slot"] and buy["bank"] != launch["bank"]
                if not same or pre_creation or bank_conflict or missing_bank or buy["epoch"] != launch["epoch"]:
                    conflicts.append(buy)
                    continue
                valid.append(buy)
            valid.sort(key=lambda e: int(e["receivedNs"]))
            first = valid[0] if valid else None
            position = min(valid, key=lambda e: (e["slot"], e["index"] if isinstance(e["index"], int) else -1)) if valid and all(isinstance(e["index"], int) for e in valid) else None
            rows.append({
                "launch": launch,
                "firstReceipt": first,
                "earliestObservedChainPosition": position,
                "observedBuyFrames": len(valid),
                "conflictingFrames": len(conflicts),
                "streamGapAfterLaunch": last_epoch != launch["epoch"],
                "coverageLimitReached": bool(self.dropped_buys),
                "launchToFirstReceiptMs": round((int(first["receivedNs"])-int(launch["receivedNs"]))/1e6, 3) if first else None,
                "firstReceiptSlotOffset": first["slot"]-launch["slot"] if first else None,
                "observedThroughMs": round((end_ns-int(launch["receivedNs"]))/1e6, 3),
                "trackedCandidateCount": len(all_buys),
                "actualRankProven": False,
            })
        return {"races": rows, "droppedBuyFrames": self.dropped_buys,
                "droppedLaunches": self.dropped_launches, "trackedBuyFrames": len(self.seen_buys)}
