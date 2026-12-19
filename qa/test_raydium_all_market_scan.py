import unittest
from raydium_all_market_scan import *
class Scan(unittest.TestCase):
    def a(self,n):return ['acct'+str(i) for i in range(n)]
    def create(self,fam,name,a,data=None):
        return classify(PROGRAMS[fam],data or disc(name)+bytes(30),a,{}, {},{"slot":1})
    def test_cpmm(self):
        for v,shift in [('initialize',0),('initialize_v2',0),('initialize_with_permission',1)]:
            a=self.a(22);a[4+shift]=SOL;a[12+shift]=FEE_ACCOUNT
            e=self.create('CPMM',v,a);self.assertEqual(e['type'],'LAUNCH');self.assertTrue(e['solPair'])
    def test_clmm(self):
        for v,i in [('create_pool',0),('create_customizable_pool',0),('create_customizable_pool_v2',1)]:
            a=self.a(16);a[3+i]=SOL
            self.assertEqual(self.create('CLMM',v,a)['type'],'LAUNCH')
    def test_amm(self):
        for n,i in [(19,0),(21,1)]:
            a=self.a(n);a[0]=SPL;a[7+i]=SOL
            self.assertEqual(self.create('AMM','1',a,bytes([1])+bytes(25))['type'],'LAUNCH')
    def test_launchlab(self):
        for v in ['initialize','initialize_v2','initialize_with_token2022']:
            a=self.a(18);a[7]=SOL;a[11]=T22
            e=self.create('LaunchLab',v,a); self.assertEqual(e['type'],'LAUNCH');self.assertEqual(e['tokenPrograms'][0],T22)
        self.assertEqual(self.create('LaunchLab','migrate_to_cpswap',[])['type'],'MIGRATION')
    def test_non_sol_and_invalid(self):
        a=self.a(21);a[12]=FEE_ACCOUNT
        e=self.create('CPMM','initialize_v2',a);self.assertFalse(e['solPair']);self.assertIsNone(e['mint'])
        self.assertEqual(self.create('CPMM','initialize_v2',[])['type'],'UNRESOLVED')
    def test_vault_evidence(self):
        a=self.a(13);a[10]=SOL;a[11]='mintB'
        pre={a[6]:(SOL,100,SPL),a[7]:('mintB',100,SPL)}
        post={a[6]:(SOL,120,SPL),a[7]:('mintB',90,SPL)}
        e=classify(PROGRAMS['CPMM'],disc('swap_base_input'),a,pre,post,{})
        self.assertEqual(e['direction'],'BUY_SOL');self.assertEqual(e['evidence'],'VAULT_DELTA')
    def test_stable_router(self):
        a=self.a(9);pre={a[3]:(SOL,100,SPL),a[4]:('mintB',100,SPL)};post={a[3]:(SOL,120,SPL),a[4]:('mintB',90,SPL)}
        self.assertEqual(classify(PROGRAMS['Stable'],bytes([9]),a,pre,post,{})['direction'],'BUY_SOL')
        self.assertEqual(self.create('Router','other',[])['type'],'ROUTE')
if __name__=='__main__':unittest.main()
