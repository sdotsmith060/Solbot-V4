import unittest
from unittest.mock import patch
from raydium_top_two_archive import audit_prefix,summarize,PROGRAMS,SPL,SOL
class TopTwo(unittest.TestCase):
    def event(self,kind,slot,index,payer,signature,**kw):
        return dict(type=kind,family="CPMM",pool="pool",slot=slot,index=index,payer=payer,signature=signature,signers=[payer],mints=[SOL,"mint"],solPair=True,tokenPrograms=[SPL,SPL],blockTime=100,**kw)
    def history(self,events):
        return [{"slot":e["slot"],"transactionIndex":e["index"],"transaction":{"signatures":[e["signature"]]},"event":e} for e in events]
    def test_rank_and_creator(self):
        a=self.event("LAUNCH",10,2,"creator","a",requestedOpenTime=0)
        b=self.event("SWAP",10,3,"creator","b",direction="BUY_SOL")
        c=self.event("SWAP",11,2,"x","c",direction="BUY_SOL")
        d=self.event("SWAP",12,1,"y","d",direction="BUY_SOL")
        with patch("raydium_top_two_archive.decode",side_effect=lambda x:[x["event"]]):
            row=audit_prefix(self.history([d,b,a,c]),a)
        self.assertEqual(row["status"],"TWO_FINALIZED_EXTERNAL_BUYS_OBSERVED")
        self.assertEqual((row["firstLagSlots"],row["secondLagSlots"]),(1,2))
        self.assertEqual(row["allObservedPurchases"][0]["payer"],"creator")
        self.assertEqual(summarize([row])["CPMM"]["inclusionWindowBySlotOffset"]["1"]["aheadOfSecondBuyerSlotOnly"],1)
    def test_ambiguous_early(self):
        a=self.event("LAUNCH",10,1,"creator","a",requestedOpenTime=0)
        b=self.event("SWAP",11,1,"x","b",direction="UNKNOWN")
        with patch("raydium_top_two_archive.decode",side_effect=lambda x:[x["event"]]):row=audit_prefix(self.history([a,b]),a)
        self.assertEqual(row["status"],"EARLY_SWAP_AMBIGUOUS")
    def test_missing_position(self):
        a=self.event("LAUNCH",10,None,"x","a")
        self.assertEqual(audit_prefix(self.history([a]),a)["status"],"POSITION_UNAVAILABLE")
    def test_scheduled_excluded(self):
        a=self.event("LAUNCH",10,2,"creator","a",requestedOpenTime=200)
        b=self.event("SWAP",11,1,"x","b",direction="BUY_SOL")
        c=self.event("SWAP",12,1,"y","c",direction="BUY_SOL")
        with patch("raydium_top_two_archive.decode",side_effect=lambda x:[x["event"]]):
            r=audit_prefix(self.history([a,b,c]),a)
        self.assertFalse(r["creationIsTradabilityAnchor"])
        self.assertEqual(summarize([r])["CPMM"]["classicImmediateDistinctPayerCohort"],0)
if __name__=="__main__":unittest.main()
