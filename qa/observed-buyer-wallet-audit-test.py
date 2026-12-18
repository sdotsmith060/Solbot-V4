import importlib.util,pathlib,unittest
p=pathlib.Path(__file__).with_name("observed-buyer-wallet-audit.py")
s=importlib.util.spec_from_file_location("audit",p);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
def b58(x):
 n=int.from_bytes(x,"big");a=""
 while n:n,r=divmod(n,58);a=m.A[r]+a
 return "1"*(len(x)-len(x.lstrip(b"\0")))+a
class Tests(unittest.TestCase):
 def test_attribution(self):
  t={"slot":1,"signature":"sig","curve":"curve","mint":"mint"}
  keys=[m.PUMP,"mint","curve","buyer","other"]
  ac=[4,1,4,4,4,2,4,4,3]
  tx={"slot":1,"transaction":{"signatures":["sig"],"message":{"accountKeys":keys,"instructions":[]}},"meta":{"err":None,"innerInstructions":[{"instructions":[{"programIdIndex":0,"accounts":ac,"data":b58(m.disc("buy_v3"))}]}]}}
  self.assertEqual(m.attribute(t,tx),["buyer"])
  self.assertEqual(m.attribute({**t,"mint":"wrong"},tx),[])
  tx["meta"]["err"]="failed"
  self.assertEqual(m.attribute(t,tx),[])
 def test_counts(self):
  base={"status":"VERIFIED","scopes":["pre_sign"],"creatorSigner":"creator"}
  rows=[{**base,"users":["a"],"mint":"m1"},{**base,"users":["a","creator"],"mint":"m2"}]
  r=m.summarize(rows,"pre_sign")
  self.assertEqual(r["distinctBuyerAccounts"],2)
  self.assertEqual(r["buyerAccountsRepeatedAcrossLaunches"],1)
  self.assertEqual(r["sameAsCreationSignerTransactions"],1)
if __name__=="__main__":unittest.main()
