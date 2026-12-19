"""Synthetic shape/order/math checks; no blockchain network access."""
import unittest
from unittest.mock import patch
import raydium_cpmm_first_buyer_profit_study as m

def tx(signature,slot,index,when,payer,raw,ixkeys,pre=None,post=None):
    keys=[payer,m.CPMM]+[x for x in ixkeys if x not in (payer,m.CPMM)]
    keys=list(dict.fromkeys(keys))
    def balances(pair):
        if pair is None:return []
        return [{"accountIndex":keys.index(k),"mint":mint,"programId":m.SPL,
                 "uiTokenAmount":{"amount":str(amount)}} for k,mint,amount in
                [("BASEVAULT","TOKEN",pair[0]),("SOLVAULT",m.SOL,pair[1])]]
    r={"slot":slot,"blockTime":when,
       "transaction":{"signatures":[signature],"message":{"accountKeys":keys,"header":{"numRequiredSignatures":1},
           "instructions":[{"programIdIndex":1,"accounts":[keys.index(x) for x in ixkeys],"data":m.b58encode(raw)}]}},
       "meta":{"err":None,"preTokenBalances":balances(pre),"postTokenBalances":balances(post),"fee":5000}}
    if index is not None:r["transactionIndex"]=index
    return r

def creation():
    keys=["CREATOR","CONFIG","AUTH","POOL","TOKEN",m.SOL,"LP","U0","U1","ULP","BASEVAULT","SOLVAULT",m.FEE_ACCOUNT,
          "OBS",m.SPL,m.SPL,m.SPL]
    return tx("CREATESIG",100,0,1000,"CREATOR",m.INIT+bytes(24),keys,post=(10**12,10**10))

def buy(label,slot,index,t,payer,pre,post):
    return tx(label,slot,index,t,payer,m.disc("swap_base_input")+bytes(16),[payer,"AUTH","CONFIG","POOL","USER_IN","USER_OUT","BASEVAULT","SOLVAULT"],pre,post)

class StudyTests(unittest.TestCase):
    def test_creation(self):
        r=m.creations(creation())
        self.assertEqual(len(r),1)
        self.assertEqual(r[0]["pool"],"POOL")
        self.assertEqual(r[0]["estimatedOpenTime"],1001)
        self.assertTrue(r[0]["standardSPL"])
        self.assertEqual(r[0]["initialReserves"],(10**12,10**10))
    def test_first_buyer_and_marks(self):
        c=creation();p=m.creations(c)[0]
        first=buy("A",101,2,1001,"A",(10**12,10**10),(99*10**10,101*10**8))
        subsequent=[
            buy("B",102,0,1002,"B",(99*10**10,101*10**8),(98*10**10,102*10**8)),
            buy("C",103,0,1003,"C",(98*10**10,102*10**8),(97*10**10,103*10**8)),
            buy("D",104,0,1004,"D",(97*10**10,103*10**8),(96*10**10,104*10**8))]
        r=m.analyze(p,[subsequent[2],first,c,*subsequent[:2]],1010,True)
        self.assertEqual(r["status"],"ENTRY_MARKABLE")
        self.assertEqual(r["firstExternalBuy"]["signature"],"A")
        self.assertEqual(r["creationToFirstSlots"],1)
        self.assertEqual(r["estimatedOpenToFirstSeconds"],0)
        self.assertIn("buyers_3",r["marks"])
        self.assertEqual(r["marks"]["buyers_3"]["atSlot"],104)
        self.assertEqual(r["marks"]["seconds_1"]["atSlot"],101)
        self.assertNotIn("seconds_10",r["marks"])
        self.assertNotIn("buyers_5",r["marks"])
    def test_missing_same_slot_index(self):
        c=creation();p=m.creations(c)[0]
        a=buy("A",101,None,1001,"A",(10**12,10**10),(99*10**10,101*10**8))
        b=buy("B",101,None,1001,"B",(99*10**10,101*10**8),(98*10**10,102*10**8))
        self.assertEqual(m.analyze(p,[c,a,b],1010,True)["status"],"SAME_SLOT_ORDER_UNVERIFIED")
    def test_creator_not_external(self):
        c=creation();p=m.creations(c)[0]
        a=buy("A",101,1,1001,"CREATOR",(10**12,10**10),(99*10**10,101*10**8))
        b=buy("B",102,1,1002,"B",(99*10**10,101*10**8),(98*10**10,102*10**8))
        r=m.analyze(p,[c,a,b],1014,True)
        self.assertEqual(r["firstExternalBuy"]["signature"],"B")
        self.assertEqual(r["creatorOrRelatedKeyBuys"],1)
    def test_no_buy(self):
        c=creation();p=m.creations(c)[0]
        self.assertEqual(m.analyze(p,[c],1100,True)["status"],"NO_INDEPENDENT_BUY")
    def test_zero_spend_guard(self):
        with patch.dict("os.environ",{},clear=True):
            with self.assertRaisesRegex(SystemExit,"READ_ONLY_MODE_REQUIRED"):m.main()

if __name__=="__main__":unittest.main()
