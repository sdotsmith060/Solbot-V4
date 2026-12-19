#!/usr/bin/env python3
"""Read-only creation-fill price replay. No wallet, signing, or trades."""
import base64
import hashlib
import json
import os
import statistics
import struct
import sys
import time
import urllib.request

TAG = hashlib.sha256(b'event:TradeEvent').digest()[:8]
ALPH = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
HORIZONS = (5, 10, 20, 30, 60, 120, 180)
PRINCIPAL = 1_000_000
NETWORK_FEES = 50_000  # Two configured transactions at 25k lamports each.
TRADING_FEE_BPS = 125  # Pump bonding-curve fee on each side; estimated from published rate.
MAX_PAGES = 3

def b58(s):
    n = 0
    for c in s:
        n = n * 58 + ALPH.index(c)
    return bytes([0]) * (len(s) - len(s.lstrip('1'))) + n.to_bytes((n.bit_length() + 7) // 8, 'big')

def rpc(method, params):
    body = json.dumps(dict(jsonrpc='2.0', id=1, method=method, params=params)).encode()
    for attempt in range(3):
        try:
            req = urllib.request.Request(os.environ['RPC_URL_2'], body, {'Content-Type': 'application/json'})
            with urllib.request.urlopen(req, timeout=30) as response:
                obj = json.load(response)
            if 'error' in obj:
                raise ValueError(obj['error'])
            return obj['result']
        except Exception:
            if attempt == 2:
                raise
            time.sleep(attempt + 1)

def events(row, mint_bytes):
    if row.get('meta', {}).get('err'):
        return []
    out = []
    for line in row['meta'].get('logMessages') or []:
        if not line.startswith('Program data: '):
            continue
        try:
            b = base64.b64decode(line[14:], validate=True)
        except ValueError:
            continue
        if len(b) < 113 or b[:8] != TAG or b[8:40] != mint_bytes:
            continue
        ts, vs, vt = struct.unpack_from('<qQQ', b, 89)
        out.append(dict(ts=ts, vs=vs, vt=vt, slot=row['slot'], buy=bool(b[56])))
    return out

def sample(s):
    mint, curve = s['mint'], s['curve']
    created = int(s['stream_created_ms'] / 1000)
    raw = base64.b64decode(s['stream_curve']['data_b64'])
    vt0, vs0 = struct.unpack_from('<QQ', raw, 8)
    amount = PRINCIPAL * vt0 // (vs0 + PRINCIPAL)
    after_buy_fee = PRINCIPAL * (10_000 - TRADING_FEE_BPS) // 10_000
    fee_tokens = after_buy_fee * vt0 // (vs0 + after_buy_fee)
    opts = dict(commitment='finalized', encoding='json', maxSupportedTransactionVersion=127,
                transactionDetails='full', sortOrder='desc', limit=1000,
                filters={'status': 'succeeded', 'slot': {'gte': s['slot']},
                         'blockTime': {'lte': created + 180}})
    rows = []
    next_page = None
    for i in range(MAX_PAGES):
        if next_page:
            opts['paginationToken'] = next_page
        page = rpc('getTransactionsForAddress', [curve, opts])
        batch = page.get('data', [])
        rows.extend(batch)
        next_page = page.get('paginationToken')
        if not next_page or not batch or min((r['blockTime'] for r in batch if r.get('blockTime')), default=created + 180) <= created + 5:
            break
    es = [e for row in rows for e in events(row, b58(mint))]
    marks = []
    for h in HORIZONS:
        target = created + h
        eligible = [e for e in es if e['ts'] <= target]
        if eligible:
            e = max(eligible, key=lambda x: (x['ts'], x['slot']))
            vs, vt = e['vs'], e['vt']
            age = target - e['ts']
            status = 'recent' if age <= 15 else 'stale'
        elif rows and min(r['slot'] for r in rows) <= s['slot']:
            vs, vt, age, status = vs0, vt0, h, 'creation_state_only'
        else:
            marks.append(dict(seconds=h, status='incomplete_history'))
            continue
        gross = amount * vs // (vt + amount)
        fee_gross = fee_tokens * vs // (vt + fee_tokens)
        fee_proceeds = fee_gross * (10_000 - TRADING_FEE_BPS) // 10_000
        marks.append(dict(seconds=h, status=status, markAgeSeconds=age,
                          grossLamports=gross, noTradingFeeNetLamports=gross-PRINCIPAL-NETWORK_FEES,
                          estimatedFeeNetLamports=fee_proceeds-PRINCIPAL-NETWORK_FEES))
    return dict(mint=mint, creationSlot=s['slot'],
                embeddedBuyCount=s.get('embedded_buy_count'),
                embeddedBuyLamports=s.get('embedded_buy_lamports'),
                sourceMatched=not s.get('stream_superseded') and s.get('stream_curve', {}).get('signature') == s['signature'],
                creationLogsAvailable=s.get('creation_logs_available'),
                modeledTokensBeforeFees=amount, modeledTokensAfterBuyFee=fee_tokens, rowsRead=len(rows), pagesRead=i+1,
                historyComplete=bool(rows and min(r['slot'] for r in rows) <= s['slot']),
                marks=marks)

def main():
    with open(sys.argv[1], encoding='utf-8') as f:
        cohort = [e for line in f if (e := json.loads(line)).get('kind') == 'launch'
                  and e.get('stream_curve') and not e.get('stream_superseded')
                  and e['stream_curve'].get('signature') == e['signature']]
    if not cohort:
        raise SystemExit('NO_EXACT_CREATION_CURVES')
    print('COHORT_SIZE=' + str(len(cohort)), flush=True)
    deadline = max(e['stream_created_ms'] for e in cohort) / 1000 + 184
    if time.time() < deadline:
        time.sleep(deadline - time.time())
    samples = []
    for s in cohort:
        try:
            result = sample(s)
            samples.append(result)
            print('SAMPLE=' + json.dumps(result, separators=(',', ':')), flush=True)
        except Exception as exc:
            result = dict(mint=s['mint'], status='RPC_OR_DECODE_ERROR', error=str(exc).split('https:')[0][:120])
            samples.append(result)
            print('SAMPLE=' + json.dumps(result), flush=True)
    aggregate = {}
    for h in HORIZONS:
        values = [m['estimatedFeeNetLamports'] for s in samples for m in s.get('marks', [])
                  if m['seconds'] == h and m['status'] == 'recent']
        aggregate[str(h)] = dict(recent=len(values), modeledWinsAfterFees=sum(v > 0 for v in values),
                                  medianNetLamports=statistics.median(values) if values else None)
    report = dict(note='Modeled immediate creation fill and published trading fee, not actual execution. Competing buys, variable fees, migration, execution risk, and exit success omitted.',
                  principalLamports=PRINCIPAL, assumedNetworkFeesLamports=NETWORK_FEES, assumedTradingFeeBpsEachSide=TRADING_FEE_BPS,
                  cohortCount=len(cohort), aggregate=aggregate, samples=samples)
    os.makedirs('results', exist_ok=True)
    with open('results/pump-profit-cohort.json', 'w', encoding='utf-8') as f:
        json.dump(report, f, indent=2)
    print('AGGREGATE=' + json.dumps(aggregate, separators=(',', ':')), flush=True)

if __name__ == '__main__':
    main()
