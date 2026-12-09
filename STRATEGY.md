# BTC Ledger bot — trend + dip, drawdown-first

A paper-trading bot for make.fun's BTC Ledger competition. It starts with 1 BTC,
trades ETH, SOL and RAY against BTC on 15-minute candles, and is scored on the
BTC it keeps multiplied by one minus its worst drawdown. So the bot is built
around one idea: **only be invested when the trend is paying you, size by how
strong that trend is, and leave fast when it stops.**

## How it decides

For each asset it keeps the closes it has seen and computes:

- a fast and a slow exponential moving average (EMA) of closes,
- momentum over a medium lookback and a short one (a third as long),
- a cross-asset rank: which of ETH/SOL/RAY has the strongest medium momentum.

**Entries.** An asset is in an uptrend when its close is above the slow EMA and
the fast EMA is above the slow EMA. Inside an uptrend the bot buys when either:

- *Trend entry* — medium momentum is at least the entry threshold and short
  momentum is not negative, and the asset ranks among the strongest movers.
  The buy size scales with trend strength (close vs slow EMA): stronger trend,
  bigger position, capped by a maximum total exposure across all assets.
- *Dip entry* — the close has pulled back below the fast EMA by a small band
  (a shallow dip, not a collapse) while the uptrend is intact and the candle
  itself closes up, i.e. the dip is already turning.

**Pyramiding.** While holding, if the asset prints a fresh high over the
pyramid lookback and stays above the slow EMA, the bot adds a smaller slice,
again capped by total exposure. Winners get bigger; losers never do.

**Exits.** A position is sold in full when any of these fires:

- a trailing stop: close falls the stop distance below the highest close since
  entry,
- a hard stop: close falls the hard distance below the entry reference close,
- a trend break: close drops below the fast EMA by the break margin,
- a take-profit or a maximum holding time, when configured.

After an exit the asset cools down for a few bars before it can be bought again.

**Portfolio brake.** The bot tracks its own equity curve (BTC balance plus
positions marked at the latest closes, mirroring the ledger's exact integer
math). If equity drawdown from its peak reaches the brake threshold, it sells
everything and sits out for a cooldown. Because the score multiplies final BTC
by (1 − worst drawdown), avoiding one deep drawdown is worth more than
catching one extra rally.

**Bookkeeping.** The bot mirrors the market exactly: orders fill at the next
candle's open, buys spend a percentage of equity and pay the 0.3% fee, sells
are sized as a percentage of equity capped at the position, and pending orders
are applied or discarded on the asset's next line depending on whether that
line is the very next step. It never sends an order the ledger would reject
for insufficient BTC.

**Prize-eligibility fallback.** A hold-only run cannot win anything, so if the
bot has made no filled trade by a late step, it buys a minimum 20% slice of
the strongest asset once and sells it a few bars later — one small, deliberate
trade instead of none. No new entries are opened in the final steps.

Everything is deterministic: same candles in, same decisions out. Prices are
compared as exact integers (BigInt); floats are used only for signals.
