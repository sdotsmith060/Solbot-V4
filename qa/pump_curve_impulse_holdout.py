#!/usr/bin/env python3
"""Fresh Pump.fun curve velocity / order-flow concentration forward holdout.

ONLY reads Yellowstone public-chain state. Imports the working QA collector and
extends it without touching the production bot. No wallet, signing, broadcasts.
All policies and exits are locked before collecting fresh data.
"""
import importlib.util
import json
import os
import sys
import time
from pathlib import Path

if "--self-test" in sys.argv:
    os.environ.setdefault("PUBLICNODE_TOKEN", "SELFTEST")

spec = importlib.util.spec_from_file_location(
    "pump_curve_prior_research", "qa/pump_curve_organic_holdout.py")
old = importlib.util.module_from_spec(spec)
spec.loader.exec_module(old)

# We explicitly keep a one-entry-per-token-per-policy control.
old.AFTER_SECONDS = (5, 10, 15, 30, 60)
old.POLICIES = {
    "control": {"description": "prior live baseline"},
    "impulse": {"description": "6-second accelerating and diversified SOL inflow"},
    "distributed": {"description": "sustained inflow without a single-wallet-size surge"}
}
EXIT_SPECS = {
    "tp8_sl8_time15": (0.0008, -0.0008, 15),
    "tp15_sl10_time30": (0.0015, -0.0010, 30)
}
SLIPPAGE_STRESS_SOL = 0.0002  # an extra 2% of 0.01 SOL per hypothetical trade
FLOW_WINDOW = 30.0

class ImpulseStudy(old.Study):
    def __init__(self, max_curves):
        super().__init__(max_curves)
        self.feature_observations = 0

    @staticmethod
    def lagged_state(states, when, seconds, tolerance):
        # Never use a state later than the required reference time.
        older = [(t, s) for t, s in states if 0 <= when-t-seconds <= tolerance]
        return max(older, key=lambda x:x[0]) if older else None

    @staticmethod
    def flow_concentration(states, when, seconds):
        recent = [(t,x["rs"]) for t,x in states if 0<=when-t<=seconds]
        deltas = [b[1]-a[1] for a,b in zip(recent,recent[1:])]
        pos=[v for v in deltas if v>0]
        neg=[-v for v in deltas if v<0]
        amount=sum(pos)
        if amount==0:return None,None,len(pos)
        return max(pos)/amount, amount/(amount+sum(neg)),len(pos)

    def select(self, r, s, when):
        if (s["complete"] or not 30<=s["progress"]<100
            or (self.selection_deadline is not None and when>self.selection_deadline)):
            return
        # All timestamps refer only to delivered, past observations.
        while r["trades"] and when-r["trades"][0][0]>FLOW_WINDOW:
            r["trades"].popleft()
        tx = [t for t in r["trades"] if 0<=when-t[0]<=FLOW_WINDOW]
        buys = [t for t in tx if t[1]=="buy" and t[2]!=s["creator"]]
        sells = [t for t in tx if t[1]=="sell"]
        unique=len({t[2] for t in buys})
        ratio=len(buys)/(len(buys)+len(sells)) if buys or sells else 0

        past30 = self.lagged_state(r["states"],when,4,26)
        base_growth=s["rs"]-(past30[1]["rs"] if past30 else s["rs"])
        # A velocity feature needs real updates in both windows. Missing
        # observations are NEVER treated as zero sales or fast buying.
        past6 = self.lagged_state(r["states"],when,5,5)
        past20 = self.lagged_state(r["states"],when,18,10)
        v6 = s["rs"]-past6[1]["rs"] if past6 else None
        v20 = s["rs"]-past20[1]["rs"] if past20 else None
        prev14 = past6[1]["rs"]-past20[1]["rs"] if past6 and past20 else None
        acceleration = (
            (v6/6)/max(prev14/14, 1e7) if v6 is not None and prev14 is not None
            else None
        )
        concentration,positive_share,positive_ticks=self.flow_concentration(
            r["states"],when,20)
        self.feature_observations+=1

        for policy in old.POLICIES:
            if policy in r["bands"]:continue
            if policy=="control":
                good=(len(buys)>=5 and unique>=4 and ratio>=.65
                      and base_growth>=300_000_000)
            elif policy=="impulse":
                good=(s["progress"]<85 and len(buys)>=12 and unique>=8
                      and ratio>=.70 and v6 is not None and v6>=700_000_000
                      and v20 is not None and v20>=1_300_000_000
                      and acceleration is not None and acceleration>=1.6
                      and concentration is not None and concentration<=.75
                      and positive_ticks>=3)
            else: # distributed
                good=(s["progress"]<85 and len(buys)>=20 and unique>=14
                      and ratio>=.70 and v20 is not None and v20>=2_000_000_000
                      and concentration is not None and concentration<=.48
                      and positive_share is not None and positive_share>=.68
                      and positive_ticks>=6)
            if not good:
                self.metrics["rejected_"+policy]+=1
                continue

            r["bands"].add(policy)
            key=(r["curve"],policy)
            band=max(b for b in old.BANDS if b<=s["progress"])
            event={"mint":r["mint"],"curve":r["curve"],"signal_wall":when,
                   "policy":policy,"band":band,"progress":s["progress"],
                   "prior_sol_delta":round(base_growth/1e9,6),
                   "inflow_last_6s_sol":round(v6/1e9,5) if v6 is not None else None,
                   "inflow_last_20s_sol":round(v20/1e9,5) if v20 is not None else None,
                   "acceleration":round(acceleration,4) if acceleration is not None else None,
                   "max_single_positive_delta_share":round(concentration,4) if concentration is not None else None,
                   "positive_flow_fraction":round(positive_share,4) if positive_share is not None else None,
                   "positive_ticks_20s":positive_ticks,
                   "buy_events_30s":len(buys),"sell_events_30s":len(sells),
                   "distinct_buy_signers_proxy":unique,
                   "buy_count_ratio":round(ratio,4),
                   "entry":None,"entry_wall":None,"marks":{},
                   "dynamic_exits":{},"status":"AWAITING_FUTURE_UPDATE"}
            self.signals[key]=event
            self.metrics["signals_"+policy]+=1
            self.metrics["signals"]+=1
            print("IMPULSE_SIGNAL="+json.dumps({
                k:v for k,v in event.items() if k not in ("entry","marks","dynamic_exits")
            }), flush=True)

    def on_state(self, curve, raw, when):
        super().on_state(curve, raw, when)
        # Model executable-decision latency by using only a subsequent curve
        # state. Stops use FIRST state satisfying rule, not best future mark.
        s=old.curve_state(raw)
        if not s or s.get("exclude"):return
        for e in self.signals.values():
            if e["curve"]!=curve or e["entry"] is None:continue
            elapsed=when-e["entry_wall"]
            if elapsed<0.2:continue
            for name,(profit,stop,timeout) in EXIT_SPECS.items():
                if name in e["dynamic_exits"]:continue
                raw_pnl=old.evaluate(e["entry"],s)
                if raw_pnl is None:
                    if s["complete"]:
                        e["dynamic_exits"][name]={"status":"GRADUATED_NEEDS_PUMPSWAP_QUOTE",
                                                 "elapsed":round(elapsed,3),"net_sol":None}
                    continue
                if raw_pnl>=profit or raw_pnl<=stop or elapsed>=timeout:
                    e["dynamic_exits"][name]={
                        "status":"PRICE_TARGET" if raw_pnl>=profit else
                                 "STOP_TRIGGER" if raw_pnl<=stop else "TIME_EXIT",
                        "elapsed":round(elapsed,3),
                        "net_sol":round(raw_pnl,8),
                        "stress_net_sol":round(raw_pnl-SLIPPAGE_STRESS_SOL,8),
                        "curve_progress":s["progress"]
                    }

    def finish(self):
        super().finish()
        path=Path("results/pump_curve_organic_holdout.json")
        report=json.loads(path.read_text())
        # Existing forward evaluator includes 5/10/15/30/60 second fixed
        # exits; extend it with path-dependent rules and summary by policy.
        dynamic_groups=[]
        for policy in old.POLICIES:
            for label in EXIT_SPECS:
                cohort=[e for e in self.signals.values() if e["policy"]==policy]
                values=[e["dynamic_exits"].get(label,{}).get("net_sol") for e in cohort]
                vals=[v for v in values if v is not None]
                missing=len(values)-len(vals)
                dynamic_groups.append({
                    "policy":policy,"exit_rule":label,
                    "signals":len(values),"valued":len(vals),"missing":missing,
                    "wins":sum(v>0 for v in vals),
                    "losses":sum(v<=0 for v in vals),
                    "mean_net_sol":round(sum(vals)/len(vals),9) if vals else None,
                    "sum_net_sol":round(sum(vals),9),
                    "stress_mean_sol":round((sum(vals)-len(vals)*SLIPPAGE_STRESS_SOL)/len(vals),9) if vals else None,
                    "full_loss_missing_sensitivity_sol":round(sum(vals)-missing*.01,9),
                    "remove_best_trade_net_sol":round(sum(vals)-max(vals),9) if len(vals)>1 else None
                })
        report["study"]="fresh_curve_velocity_concentration_and_path_exits"
        report["policies_locked_precollection"]=old.POLICIES
        report["dynamic_exit_rules"]=EXIT_SPECS
        report["dynamic_exit_groups"]=dynamic_groups
        report["additional_slippage_stress_sol"]=SLIPPAGE_STRESS_SOL
        report["features_from_past_only"]=True
        report["features_observed"]=self.feature_observations
        report["caveats"]= [
            "Hypothetical reserves, not actual filled swaps; latency and exact fees unknown",
            "Dynamic stops evaluated on first available after-threshold state (can gap)",
            "No PumpSwap exit simulation on graduation (counted missing)",
            "Not proven profitable; 1 small fresh holdout cannot establish expectancy"
        ]
        report["signals"]=[{k:v for k,v in e.items() if k!="entry"} for e in self.signals.values()]
        Path("results/pump_curve_impulse_holdout.json").write_text(json.dumps(report,indent=2))
        lines=["# Fresh Pump.fun curve acceleration holdout",
               "All signals timestamped prospectively, no wallet / no send.",
               "",
               "## Fixed horizon marks (hypothetical 0.01 SOL positions)",
               "| Policy | Horizon | Signals | Valued | Wins | Losses | Missing | Mean SOL | Missing-as-loss net SOL |",
               "|---|---|---:|---:|---:|---:|---:|---:|---:|"]
        for x in report["groups"]:
            lines.append("| {policy} | {horizon} | {signals} | {valued} | {wins} | {losses} | {missing} | {mean_net_sol} | {missing_full_principal_loss_sensitivity_sol} |".format(**x))
        lines.extend(["","## Fixed take profit / stop loss / timeout marks",
                      "| Policy | Exit | Signals | Valued | Wins | Losses | Missing | Avg SOL | Additional 2% cost stress avg SOL |",
                      "|---|---|---:|---:|---:|---:|---:|---:|---:|"])
        for x in dynamic_groups:
            lines.append("| {policy} | {exit_rule} | {signals} | {valued} | {wins} | {losses} | {missing} | {mean_net_sol} | {stress_mean_sol} |".format(**x))
        lines.append("\n**No trades. Not proof of executable profitability.**")
        Path("results/pump_curve_impulse_summary.md").write_text("\n".join(lines)+"\n")
        if os.environ.get("GITHUB_STEP_SUMMARY"):
            with open(os.environ["GITHUB_STEP_SUMMARY"],"a") as f:
                f.write("\n".join(lines)+"\n")
        print("IMPULSE_FINAL="+json.dumps({
            "metrics":dict(self.metrics),
            "fixed":report["groups"],"dynamic":dynamic_groups,
            "broadcasts":0}),flush=True)

def self_test():
    configured=old.POLICIES
    # Reuse the original decoder check with its own policy expectations.
    old.POLICIES={
        "baseline":{"min_sol":0.3},
        "selective":{"min_sol":2.0,"min_unique":15},
        "breakout":{"min_unique":30,"max_progress":79.999}}
    try:
        old.self_test()
    finally:
        old.POLICIES=configured
    assert EXIT_SPECS["tp8_sl8_time15"][2]==15
    assert old.AFTER_SECONDS==(5,10,15,30,60)
    states=[
      (80.,{"rs":5_000_000_000}),
      (86.,{"rs":6_000_000_000}),
      (92.,{"rs":6_300_000_000}),
      (97.,{"rs":7_000_000_000}),
      (100.,{"rs":7_500_000_000}),
    ]
    prior=ImpulseStudy.lagged_state(states,100.,5.,5.)
    assert prior[0]==92.
    concentration,share,count=ImpulseStudy.flow_concentration(states,100.,20.)
    assert 0<concentration<1 and share==1 and count==4
    assert old.evaluate({"vt":10000,"vs":10000,"complete":False},
                        {"vt":10000,"vs":10000,"complete":False}) < 0
    print("IMPULSE_SELF_TEST_OK",flush=True)

if __name__=="__main__":
    if "--self-test" in sys.argv:
        self_test()
    else:
        # Old collector's stream routine references its module Study global;
        # replace it with the analysis subclass only for this QA process.
        old.Study=ImpulseStudy
        Path("results").mkdir(exist_ok=True)
        import asyncio
        asyncio.run(old.stream(int(os.getenv("CURVE_MAX_POOLS","360")),
                               int(os.getenv("CURVE_DISCOVERY_SECONDS","300")),
                               int(os.getenv("CURVE_TAIL_SECONDS","105"))))
