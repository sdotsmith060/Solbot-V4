import unittest
from raydium_cpmm_live_race_tracker import RaceTracker
BASE={"pool":"pool","mint":"mint","solVault":"sol","baseVault":"token","epoch":1,"bank":1}
def launch(**overrides):
    return {**BASE,"kind":"LAUNCH","signature":"launch","slot":100,"index":8,"receivedNs":"1000000000",
            "creationSignerKeys":["creator"],"creatorOrPayer":"creator","requestedOpenTime":0,**overrides}
def buy(**overrides):
    return {**BASE,"kind":"BUY","signature":"buy","slot":101,"index":4,"receivedNs":"1100000000",
            "payer":"other","payerIsSigner":True,**overrides}
class RaceTest(unittest.TestCase):
    def summary(self,*events,last_epoch=1,cap=20000):
        t=RaceTracker(cap)
        for e in events:t.observe(e)
        return t.summarize(last_epoch,2000000000)["races"][0]
    def test_first(self):
        r=self.summary(launch(),buy(),buy(signature="next",receivedNs="1200000000",slot=102))
        self.assertEqual(r["firstReceipt"]["signature"],"buy")
        self.assertEqual(r["launchToFirstReceiptMs"],100)
        self.assertEqual(r["firstReceiptSlotOffset"],1)
        self.assertEqual(r["observedBuyFrames"],2)
    def test_out_of_order_arrival_before_launch(self):
        r=self.summary(buy(receivedNs="990000000"),launch())
        self.assertEqual(r["launchToFirstReceiptMs"],-10)
    def test_competitor_before_launch_slot_is_conflict(self):
        r=self.summary(launch(),buy(slot=99))
        self.assertIsNone(r["firstReceipt"])
        self.assertEqual(r["conflictingFrames"],1)
    def test_same_slot_same_transaction(self):
        r=self.summary(launch(),buy(signature="launch",slot=100,index=8,receivedNs="1000000000"))
        self.assertEqual(r["launchToFirstReceiptMs"],0)
    def test_first_receipt_is_not_necessarily_chain_first(self):
        r=self.summary(launch(),buy(slot=102,signature="late_chain"),buy(slot=101,signature="early_chain",receivedNs="1200000000"))
        self.assertEqual(r["firstReceipt"]["signature"],"late_chain")
        self.assertEqual(r["earliestObservedChainPosition"]["signature"],"early_chain")
    def test_other_pool(self):
        r=self.summary(launch(),buy(pool="other"))
        self.assertIsNone(r["firstReceipt"])
    def test_identity_and_same_slot_bank(self):
        r=self.summary(launch(),buy(solVault="other"),buy(signature="B",slot=100,index=10,bank=2),buy(signature="C",bank=None))
        self.assertEqual(r["conflictingFrames"],3)
        self.assertIsNone(r["firstReceipt"])
    def test_gap(self):
        r=self.summary(launch(),buy(epoch=2),last_epoch=2)
        self.assertTrue(r["streamGapAfterLaunch"])
        self.assertIsNone(r["firstReceipt"])
    def test_cpi_payer_and_creator_count(self):
        r=self.summary(launch(),buy(payer="creator",payerIsSigner=False))
        self.assertEqual(r["observedBuyFrames"],1)
    def test_dedup(self):
        r=self.summary(launch(),buy(),buy())
        self.assertEqual(r["observedBuyFrames"],1)
    def test_limit(self):
        r=self.summary(launch(),buy(),buy(signature="other"),cap=1)
        self.assertTrue(r["coverageLimitReached"])
    def test_unknown_index(self):
        r=self.summary(launch(),buy(index=None))
        self.assertIsNone(r["earliestObservedChainPosition"])
        self.assertIsNotNone(r["firstReceipt"])
    def test_no_competitor_is_not_win(self):
        r=self.summary(launch())
        self.assertIsNone(r["firstReceipt"])
        self.assertFalse(r["actualRankProven"])
if __name__=="__main__":unittest.main()
