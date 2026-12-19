import base64, hashlib, importlib.util, os, pathlib, unittest
os.environ.setdefault("PUBLICNODE_TOKEN","fixture")
spec=importlib.util.spec_from_file_location('pump_profit_collector',pathlib.Path(__file__).with_name('pump-profit-collector.py'))
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)
creation_buys,b58decode=module.creation_buys,module.b58decode
class EmbeddedBuyTests(unittest.TestCase):
 def test_embedded_buy(self):
  mint="E3xLYr9r5QeyCCr2yEBMsvqrrpQa3q21iBKfoae2pump"
  data=bytearray(129)
  data[:8]=hashlib.sha256(b"event:TradeEvent").digest()[:8]
  data[8:40]=b58decode(mint)
  data[40:48]=(987654320).to_bytes(8,"little")
  data[56]=1
  meta={6:[b"Program data: "+base64.b64encode(data)]}
  self.assertEqual(creation_buys(meta,mint),(1,987654320))
  self.assertEqual(creation_buys({},mint),(0,0))
  data[56]=0
  self.assertEqual(creation_buys({6:[b"Program data: "+base64.b64encode(data)]},mint),(0,0))
if __name__=="__main__":unittest.main()
