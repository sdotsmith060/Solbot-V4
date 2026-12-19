import importlib.util,os,pathlib,sys,types,unittest
from unittest.mock import patch
import raydium_cpmm_shadow_race_feed as m
file=pathlib.Path(__file__).with_name("publicnode-launch-adaptive-collector.py")
with patch.dict(sys.modules,{"grpc":types.ModuleType("grpc")}),patch.dict(os.environ,{"PUBLICNODE_TOKEN":"OfflineOnly"},clear=True):
    spec=importlib.util.spec_from_file_location("proto",file)
    p=importlib.util.module_from_spec(spec);spec.loader.exec_module(p)

def fixture(kind="launch",failed=False):
    keys=[bytes([i+10])*32 for i in range(21)]
    keys[0]=p.b58decode(m.CPMM)
    acc=list(range(1,18))
    if kind=="launch":
        keys[6]=p.b58decode(m.SOL);keys[13]=p.b58decode(m.FEE_ACCOUNT)
        keys[16]=keys[17]=p.b58decode(m.SPL)
        data=m.INIT+bytes(16)+(1234).to_bytes(8,"little")
    else:
        keys[11]=p.b58decode(m.SOL)
        data=next(iter(m.SWAPS))+bytes(16)
    ix=p.field(1,0)+p.field(2,bytes(acc))+p.field(3,data)
    msg=p.field(1,p.field(1,2))+b"".join(p.field(2,key) for key in keys)+p.field(4,ix)
    meta=p.field(1,b"failed") if failed else b""
    info=p.field(1,bytes(range(64)))+p.field(3,p.field(2,msg))+p.field(4,meta)+p.field(5,4)
    return p.field(4,p.field(1,info)+p.field(2,100))

class TestParser(unittest.TestCase):
    def test_launch(self):
        typ,r=m.parse_frame(fixture(),p)
        self.assertEqual(typ,"TX");self.assertEqual(len(r),1)
        self.assertEqual(r[0]["kind"],"LAUNCH")
        self.assertEqual(r[0]["requestedOpenTime"],1234)
        self.assertEqual(r[0]["creationSlot"],100)
    def test_buy(self):
        typ,r=m.parse_frame(fixture("buy"),p)
        self.assertEqual(len(r),1)
        self.assertEqual(r[0]["kind"],"BUY")
        self.assertTrue(r[0]["payerIsSigner"])
    def test_failed(self):
        self.assertEqual(m.parse_frame(fixture(failed=True),p)[1],[])
    def test_ping(self):
        self.assertEqual(m.parse_frame(p.field(6,b""),p),("PING",[]))

if __name__=="__main__":unittest.main()
