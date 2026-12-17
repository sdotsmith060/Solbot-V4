"""Fail-closed cache evidence policy for passive QA; never builds or sends trades."""
import unittest

def classify(event, curve, mint, *, generation, stream_ready, now_ms, max_age_ms=1000):
    if not stream_ready:
        return "STREAM_UNAVAILABLE"
    if not curve:
        return "CURVE_MISSING"
    if not mint:
        return "MINT_MISSING"
    for a in (curve,mint):
        if a.get("generation")!=generation:
            return "GENERATION_MISMATCH"
        age=now_ms-a.get("arrival_wall_ms",float("-inf"))
        if age<0 or age>max_age_ms:
            return "STALE_OR_FUTURE_DATA"
        if a.get("slot",-1)>event["slot"]:
            return "FUTURE_SLOT"
    if curve.get("curve")!=event["curve"] or mint.get("mint")!=event["mint"]:
        return "ACCOUNT_IDENTITY_MISMATCH"
    if curve.get("signature")!=event["signature"] or curve.get("slot")!=event["slot"]:
        return "CURVE_TRANSACTION_MISMATCH"
    if mint.get("slot")!=event["slot"] or mint.get("signature")!=event["signature"]:
        return "MINT_NOT_EXACT_EVENT"
    if any(event.get("bank_id") is None or a.get("bank_id") is None for a in (curve,mint)):
        return "BANK_ID_UNAVAILABLE"
    if any(a["bank_id"]!=event["bank_id"] for a in (curve,mint)):
        return "BANK_MISMATCH"
    # A stream account filter does not prove wallet account absence or completeness.
    # This is only a candidate for additional independent account validation.
    return "MARKET_CANDIDATE_WALLET_RPC_REQUIRED"

class Tests(unittest.TestCase):
    def setUp(self):
        self.e={"curve":"c","mint":"m","signature":"s","slot":10,"bank_id":1}
        common={"generation":2,"signature":"s","slot":10,"bank_id":1,"arrival_wall_ms":100}
        self.c={**common,"curve":"c"}
        self.m={**common,"mint":"m"}
    def classify(self,**kw):
        return classify(self.e,self.c,self.m,**({"generation":2,"stream_ready":True,"now_ms":101}|kw))
    def test_valid_market_still_requires_rpc(self):
        self.assertEqual(self.classify(),"MARKET_CANDIDATE_WALLET_RPC_REQUIRED")
    def test_disconnected(self):
        self.assertEqual(self.classify(stream_ready=False),"STREAM_UNAVAILABLE")
    def test_reconnect_generation(self):
        self.assertEqual(self.classify(generation=3),"GENERATION_MISMATCH")
    def test_stale(self):
        self.assertEqual(self.classify(now_ms=1101),"STALE_OR_FUTURE_DATA")
    def test_future_arrival(self):
        self.assertEqual(self.classify(now_ms=99),"STALE_OR_FUTURE_DATA")
    def test_future_slot(self):
        self.m["slot"]=11
        self.assertEqual(self.classify(),"FUTURE_SLOT")
    def test_wrong_identity(self):
        self.m["mint"]="wrong"
        self.assertEqual(self.classify(),"ACCOUNT_IDENTITY_MISMATCH")
    def test_wrong_curve_signature(self):
        self.c["signature"]="wrong"
        self.assertEqual(self.classify(),"CURVE_TRANSACTION_MISMATCH")
    def test_prior_mint(self):
        self.m["slot"]=9
        self.assertEqual(self.classify(),"MINT_NOT_EXACT_EVENT")
    def test_missing_bank(self):
        self.e["bank_id"]=None
        self.assertEqual(self.classify(),"BANK_ID_UNAVAILABLE")
    def test_wrong_bank(self):
        self.m["bank_id"]=3
        self.assertEqual(self.classify(),"BANK_MISMATCH")
    def test_missing_curve(self):
        self.assertEqual(classify(self.e,None,self.m,generation=2,stream_ready=True,now_ms=101),"CURVE_MISSING")
    def test_missing_mint(self):
        self.assertEqual(classify(self.e,self.c,None,generation=2,stream_ready=True,now_ms=101),"MINT_MISSING")

if __name__=="__main__":unittest.main(verbosity=2)
