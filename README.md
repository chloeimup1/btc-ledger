# BTC Ledger bot — trend + dip, drawdown-first

[![make.fun competition](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![rank](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/chloeimup1/btc-ledger/rank.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)
[![reward](https://make.fun/badge/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4/chloeimup1/btc-ledger/reward.svg)](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4)

Entry for make.fun's [BTC Ledger: Trade 3 Assets, Keep the Most BTC](https://make.fun/bounty/u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4).

The bot starts with 1 BTC and trades ETH, SOL and RAY against BTC on 15-minute
candles, deciding only from candles that have already closed. The score is the BTC it ends with multiplied by one minus its worst
drawdown, so the whole design is drawdown-first:

- **Trend entries** inside an EMA uptrend, sized by trend strength and capped
  by total exposure, only in the strongest-ranked assets.
- **Dip entries** when price pulls back below the fast EMA inside an intact
  uptrend and turns up.
- **Pyramiding** into fresh highs while a position is winning.
- **Layered exits**: trailing stop, hard stop, trend break, cooldown.
- **Portfolio brake**: if equity drawdown hits the threshold, sell everything
  and sit out — one deep drawdown costs more than one missed rally.
- **Exact bookkeeping**: the bot mirrors the ledger's integer math (fills at
  next open, 0.3% fee, equity-percentage sizing), so it never sends an order
  the replay would reject.
- A late **fallback trade** guarantees at least one filled trade, which the
  prize rules require.

`STRATEGY.md` explains the decision logic in full. `main.ts` is the whole bot:
one file, no imports, deterministic — same candles in, same decisions out.

## Run it

```
node main.ts < candles.ndjson
```

Input: one JSON candle per line (`{"asset":"ETH","t":...,"open":"...","high":"...","low":"...","close":"...","volume":"0"}`),
prices as pBTC integer strings. Output: one decision per line,
`{"action":"hold"}` or `{"action":"buy","pct":N}` / `{"action":"sell","pct":N}`.

## Local grading

With the competition kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Verified local grade

Official local grading (`grade-local --driver process`, 2026-12-09): score **1.080018** (final BTC 1.102009, worst drawdown 1.9954%, 5 trades, deterministic across regrades). Robustness checks on synthetic windows: mirrored downtrend 0.9602, shuffles 1.0063 / 1.0473, volatility x1.8 1.0806. The final window uses future candles, so the design targets robustness on unseen data rather than the practice score.
