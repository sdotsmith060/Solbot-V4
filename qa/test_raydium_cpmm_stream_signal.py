import hashlib,importlib.util,os,pathlib,unittest
from test_raydium_cpmm_shadow_race_feed import p,fixture
spec=importlib.util.spec_from_file_location("stream",pathlib.Path(__file__).with_name("raydium-cpmm-stream-signal.py"))
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
class TestStream(unittest.TestCase):
 def setUp(self):
    raw=fixture()
    self.e=m.parse_frame(raw,p)[1][0]
    self.e.update(bank=4,epoch=1,vaultProof=[{},{}])
    self.a={"account":self.e["pool"],"signature":self.e["signature"],"slot":self.e["slot"],"bank":4,"epoch":1,"writeVersion":"1"}
 def test_exact(self):self.assertEqual(m.relation(self.e,self.a,self.a),"EXACT")
 def test_missing(self):self.assertEqual(m.relation(self.e,None,None),"MISSING_POOL_WRITE")
 def test_bank(self):self.assertEqual(m.relation(self.e,{**self.a,"bank":5},self.a),"BANK_MISMATCH")
 def test_bank_missing(self):self.assertEqual(m.relation(self.e,{**self.a,"bank":None},self.a),"BANK_ID_UNAVAILABLE")
 def test_other_tx(self):self.assertEqual(m.relation(self.e,{**self.a,"signature":"other"},self.a),"WRITE_MISMATCH")
 def test_superseded(self):self.assertEqual(m.relation(self.e,self.a,{**self.a,"writeVersion":"2"}),"SUPERSEDED_POOL_WRITE")
 def test_proof_missing(self):self.assertEqual(m.relation({**self.e,"vaultProof":None},self.a,self.a),"MISSING_VAULT_PROOF")
 def test_post_balance(self):
    d=p.parse(fixture());u=p.parse(p.one(d,4));info=p.parse(p.one(u,1));msg=p.parse(p.one(p.parse(p.one(info,3)),2))
    keys=[p.b58(x) for x in msg[2]]
    balances=[]
    for key,mint in [(self.e["solVault"],m.SOL),(self.e["baseVault"],self.e["mint"])]:
      balance=p.field(1,keys.index(key))+p.field(2,mint)+p.field(3,p.field(2,9)+p.field(3,"2000000"))+p.field(4,"owner")+p.field(5,m.SPL)
      balances.append(p.field(8,balance))
    a=p.field(4,p.field(1,p.field(1,p.one(info,1))+p.field(3,p.one(info,3))+p.field(4,b"".join(balances)))+p.field(2,100))
    self.assertEqual([v["amount"] for v in m.proof(a,p,self.e)],["2000000","2000000"])
    self.assertIsNone(m.proof(fixture(),p,self.e))
 def test_account_write(self):
    a=p.field(1,p.b58decode(self.e["pool"]))+p.field(2,1000000)+p.field(3,p.b58decode(m.CPMM))+p.field(6,m.POOL_TAG+bytes(629))+p.field(7,1)+p.field(8,bytes(range(64)))
    d=p.parse(p.field(2,p.field(1,a)+p.field(2,100)+p.field(4,4)))
    item=m.account_event(d,p,100,1)
    self.assertEqual(item["account"],self.e["pool"]);self.assertEqual(item["bank"],4);self.assertFalse(item["config"])
if __name__=="__main__":unittest.main()
