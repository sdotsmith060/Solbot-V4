import importlib.util,pathlib,unittest
p=pathlib.Path(__file__).with_name("helius-publicnode-feed-comparison.py")
s=importlib.util.spec_from_file_location("test_target",p);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
class Tests(unittest.TestCase):
    def test_url(self):
        self.assertEqual(m.helius_ws_url("https://mainnet.helius-rpc.com/?api-key=mock"),"wss://beta.helius-rpc.com/?api-key=mock")
        self.assertEqual(m.helius_ws_url("https://mainnet.helius-rpc.com/?api-key=mock","logs"),"wss://mainnet.helius-rpc.com/?api-key=mock")
        for x in ["https://evil.test/?api-key=mock","http://mainnet.helius-rpc.com/?api-key=mock","https://mainnet.helius-rpc.com/?api-key=a&api-key=b"]:
            with self.assertRaises(ValueError):m.helius_ws_url(x)
    def test_prefix(self):
        raw=b"\x01"+(123).to_bytes(8,"little")+b"A"*64+b"payload"
        self.assertEqual(m.prefix(raw),(b"A"*64,123))
        self.assertIsNone(m.prefix(b"\x02"+raw[1:]))
        self.assertIsNone(m.prefix(raw[:73]))
    def test_comparison(self):
        launches={(bytes([i+1])*64,i+10,str(i)):3+i*.1 for i in range(10)}
        early={(k[0],k[1]):v-.025 for k,v in launches.items()}
        early[(b"Q"*64,100)]=2
        r=m.combine(early,launches,{"helius":0,"publicnode":0}, {"helius":8,"publicnode":8},{},{"helius":21},lambda x:x.hex())
        self.assertEqual(r["summary"]["verdict"],"EARLIER_SIGNAL_OBSERVED")
        self.assertEqual(r["summary"]["medianHeliusLeadMs"],25)
        self.assertEqual(r["summary"]["matchedLaunches"],10)
        self.assertFalse(r["summary"]["actualBotRankProven"])
        # Wrong slot cannot match.
        wrong={(k[0],k[1]+1):v for k,v in early.items()}
        r=m.combine(wrong,launches,{"helius":0,"publicnode":0},{"helius":8,"publicnode":8},{},{},lambda x:x.hex())
        self.assertEqual(r["summary"]["matchedLaunches"],0)
    def test_missing_feed(self):
        r=m.combine({}, {},{"publicnode":0},{"helius":1,"publicnode":1},{},{},lambda x:x.hex())
        self.assertEqual(r["summary"]["verdict"],"CAPABILITY_UNAVAILABLE")
if __name__=="__main__":unittest.main()
