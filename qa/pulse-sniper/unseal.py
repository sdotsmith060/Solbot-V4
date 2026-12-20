#!/usr/bin/env python3
# GitHub Actions QA only. Decrypts the exact source bundle using the Test wallet secret.
import base64,hashlib,json,os,sys
from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey,X25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives import hashes
if len(sys.argv)!=3 or os.environ.get('PULSE_TEST_AUTH')!='SEPARATE_0_03_SOL':raise SystemExit('QA authorization missing')
j=json.load(open(sys.argv[1]));assert j['version']==1
raw=bytearray(base64.b64decode(os.environ['SOLBOT_TEST_KEYPAIR_B64']));assert len(raw)==64
h=bytearray(hashlib.sha512(raw[:32]).digest()[:32]);h[0]&=248;h[31]&=127;h[31]|=64
shared=X25519PrivateKey.from_private_bytes(bytes(h)).exchange(X25519PublicKey.from_public_bytes(base64.b64decode(j['ephemeral_pub_b64'])))
for i in range(len(h)):h[i]=0
for i in range(len(raw)):raw[i]=0
key=HKDF(algorithm=hashes.SHA256(),length=32,salt=None,info=b'pulse-sniper-qa-bundle-v1').derive(shared)
plain=AESGCM(key).decrypt(base64.b64decode(j['nonce_b64']),base64.b64decode(j['ciphertext_b64']),b'pulse-sniper-qa-bundle-v1')
assert hashlib.sha256(plain).hexdigest()==j['plaintext_sha256']
fd=os.open(sys.argv[2],os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600)
with os.fdopen(fd,'wb') as out:out.write(plain)
print('Encrypted QA bundle authenticated; SHA256 '+j['plaintext_sha256'])
