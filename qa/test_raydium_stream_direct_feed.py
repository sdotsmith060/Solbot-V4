import unittest
from raydium_stream_direct_feed import direct_signal,PROGRAMS,SOL,SPL,T22
class DirectFeed(unittest.TestCase):
    def event(self,f="AMM",kind="SWAP",programs=None):
        return {"family":f,"program":PROGRAMS[f],"type":kind,"solPair":True,"tokenPrograms":programs or [SPL,SPL],"mints":[SOL,"mint"],"vaults":["solVault","baseVault"],"pool":"pool","mint":"mint","signature":"sig","slot":1,"index":1,"direction":"BUY_SOL","evidence":"VAULT_DELTA","variant":"16"}
    def test_amm_buy(self):
        e=direct_signal(self.event());self.assertEqual(e["solVault"],"solVault");self.assertEqual(e["family"],"AMM")
    def test_launchlab_launch(self):
        e=direct_signal(self.event("LaunchLab","LAUNCH"));self.assertEqual(e["kind"],"LAUNCH")
    def test_reject_unsupported(self):
        self.assertIsNone(direct_signal(self.event("CLMM")))
        self.assertIsNone(direct_signal(self.event(programs=[SPL,T22])))
        a=self.event();a["direction"]="UNKNOWN";self.assertIsNone(direct_signal(a))
if __name__=="__main__":unittest.main()
