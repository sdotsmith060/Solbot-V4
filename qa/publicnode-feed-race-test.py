import importlib.util, pathlib, unittest
p=pathlib.Path(__file__).with_name("publicnode-feed-race.py")
spec=importlib.util.spec_from_file_location("race",p);r=importlib.util.module_from_spec(spec);spec.loader.exec_module(r)
class Test(unittest.TestCase):
    def test_endpoint(self):
        self.assertEqual(r.ws_endpoint("https://mainnet.helius-rpc.com/?api-key=dummy"),"wss://mainnet.helius-rpc.com/?api-key=dummy")
        for u in ["http://mainnet.helius-rpc.com/?a=1","https://example.com/?a=1","https://user@mainnet.helius-rpc.com/?a=1","https://mainnet.helius-rpc.com:123/?a=1","https://mainnet.helius-rpc.com/"]:
            with self.assertRaises(ValueError):r.ws_endpoint(u)
    def test_ws_schema(self):
        s="1"*88;m={"method":"logsNotification","params":{"subscription":7,"result":{"context":{"slot":5},"value":{"signature":s,"err":None,"logs":[]}}}}
        self.assertEqual(r.ws_event(m,7),(s,5));self.assertIsNone(r.ws_event(m,8))
        m["params"]["result"]["value"]["err"]={};self.assertIsNone(r.ws_event(m,7))
    def test_causal(self):
        e={"signature":"s","curve":"c","slot":5,"bank":8,"proof":True,"grpc_ns":10_000_000}
        a={"signature":"s","curve":"c","slot":5,"bank_id":8,"receive_ns":9_000_000,"write_version":1}
        self.assertTrue(r.causal_ready(e,a,a,11_000_000))
        self.assertFalse(r.causal_ready({**e,"bank":None},a,a,11_000_000))
        self.assertFalse(r.causal_ready({**e,"slot":6},a,a,11_000_000))
        self.assertFalse(r.causal_ready({**e,"proof":False},a,a,11_000_000))
        self.assertFalse(r.causal_ready(e,a,{**a,"write_version":2},11_000_000))
        self.assertFalse(r.causal_ready(e,a,a,111_000_000))
    def test_matched_same_slot_only(self):
        rows=[{"signature":"s","curve":"c","kind":"launch","slot":5,"grpc_ns":10_000_000,"state_ready_ns":11_000_000,"created_to_receive_ms":34,"decode_ms":.1},
              {"signature":"t","curve":"c","kind":"buy","slot":6,"grpc_ns":20_000_000,"state_ready_ns":None,"created_to_receive_ms":35,"decode_ms":.2}]
        reports,_=r.summarize(rows,{("s",5):7_000_000,("t",7):10_000_000},0,30_000_000)
        x=reports["all"];self.assertEqual(x["grpc_eligible"],2);self.assertEqual(x["paired_alerts"],1)
        self.assertEqual(x["helius_earlier_gt1ms"],1);self.assertEqual(x["helius_minus_publicnode_alert_ms"]["p50"],-3)
        self.assertEqual(x["helius_alert_minus_publicnode_state_evidence_ms"]["p50"],-4)
    def test_boundaries(self):
        self.assertEqual(r.dist([]),None);self.assertEqual(r.dist([1,2,3,4])["p50"],2)
        self.assertEqual(r.summarize([],{},None,0)[0]["all"]["paired_alerts"],0)
if __name__=="__main__":unittest.main(verbosity=2)
