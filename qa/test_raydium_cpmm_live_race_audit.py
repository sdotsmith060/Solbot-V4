import unittest
from unittest.mock import patch
import raydium_cpmm_live_race_audit as a
L={"signature":"init","slot":50,"pool":"p","mint":"m","baseVault":"b","solVault":"s"}
P={**L,"standardSPL":True,"variant":"standard"}
def tx(sig,slot,index):return {"transaction":{"signatures":[sig]},"slot":slot,"transactionIndex":index}
def e(kind,sig,slot,index):
 return {"kind":kind,"signature":sig,"slot":slot,"index":index,"payer":"payer","external":False}
class AuditTest(unittest.TestCase):
 def call(self,rows,events,ixs=None):
    with patch.object(a,"creations",return_value=[P]),patch.object(a,"tx_parts",return_value=(None,None,None,ixs or [],None)),patch.object(a,"event",side_effect=lambda t,p:events.get(t["transaction"]["signatures"][0])):
        return a.first_observed_buy(rows,L)
 def test_first_sorted_and_creator_count(self):
    rows=[tx("b",52,1),tx("init",50,1),tx("a",51,7)]
    status,first=self.call(rows,{"a":e("BUY","a",51,7),"b":e("BUY","b",52,1)})
    self.assertEqual(status,"FINALIZED_FIRST_OBSERVED_BUY")
    self.assertEqual(first["signature"],"a")
 def test_unknown_before_purchase(self):
    rows=[tx("init",50,1),tx("a",51,7),tx("b",52,1)]
    self.assertEqual(self.call(rows,{"a":e("UNKNOWN","a",51,7),"b":e("BUY","b",52,1)})[0],"EARLIEST_PURCHASE_UNCERTAIN")
 def test_missing_anchor(self):
    self.assertEqual(self.call([tx("a",51,7)],{})[0],"FINALIZED_CREATION_NOT_AVAILABLE")
 def test_unresolved_index(self):
    self.assertEqual(self.call([tx("init",50,None)],{})[0],"BLOCK_POSITION_UNAVAILABLE")
 def test_unknown_payer_is_observed_purchase(self):
    self.assertEqual(self.call([tx("init",50,1),tx("a",51,7)],{"a":e("BUY_UNKNOWN_PAYER","a",51,7)})[0],"FINALIZED_FIRST_OBSERVED_BUY")
 def test_composite_creation(self):
    self.assertEqual(self.call([tx("init",50,1)],{},[(next(iter(a.SWAPS)),[0,0,0,"p"])])[0],"COMPOSITE_CREATION_SWAP_UNRESOLVED")
if __name__=="__main__":unittest.main()
