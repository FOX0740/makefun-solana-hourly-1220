[![make.fun · u-vinzsenzo-hourly-solana-trading-5475075b](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![rank](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/FOX0740/makefun-solana-hourly-1220/rank.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)
[![reward](https://make.fun/badge/u-vinzsenzo-hourly-solana-trading-5475075b/FOX0740/makefun-solana-hourly-1220/reward.svg)](https://make.fun/bounty/u-vinzsenzo-hourly-solana-trading-5475075b?utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b)

# Hourly Solana Trading Bot

A long-only hourly trading bot for the make.fun `solana-bars-1h` template:
seven Solana assets (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
$10,000 of paper money, hourly bars, orders decided on a bar filling at
the next bar's open. A prize requires beating an equal-weight
buy-and-hold of the whole universe, with at least 8 trades and maximum
drawdown of 25% or less.

## Strategy

- **Regime-scaled exposure.** Total invested fraction (12%–95%) follows
  market breadth — how many symbols rose over the last 18h — and the
  median 18h return, with a hard cap when the tape falls hard across the
  board. Owning less of a falling market is how a long-only bot beats
  holding it; leaning in when assets rise together keeps upside.
- **Cross-sectional rotation.** Every 8 hours capital rotates toward the
  top 6 symbols. Hourly crypto mean-reverts at short horizons and trends
  at longer ones, so the ranking buys short dips (negative 6h/12h
  returns) only when the 36h return and EMA(8) vs EMA(24) trend still
  agree, with a penalty for realised volatility. Weights are
  water-filled under the 25% per-symbol cap so concentration cannot
  silently shrink total exposure.
- **Opening probe.** With warm-up history the bot opens with a ranked
  rotation; without it, it probes with only 5% equal-weight across every
  priced symbol rather than deploying blind, and lets the first rotation
  eight hours later discriminate.
- **Guardrails.** Per-position hard stop (−8%), trailing stop armed at
  +10% peak gain with 6% give-back, a 12-hour cooldown before a stopped
  symbol can re-enter, a 4%-of-equity trade band against churn, and a
  cash buffer. Rotation sells settle one bar before rotation buys, since
  sell proceeds never fund buys in the same reply.

The bot is deterministic: no clock, no environment, no randomness, so
both grading executions produce byte-identical action logs.

## Layout

- `main.ts` — the strategy, run by the grader as `node /bot/main.ts`
  (Node 22, erasable TypeScript, no dependencies).
- `vendor/makefun-bars.ts` — the house bars-replay shim that owns the
  stdin/stdout wire protocol; the strategy only returns orders.

## Run / grade locally

With the competition kit downloaded:

```sh
cd <kit-dir>
node cli/makefun.mjs grade-local --kit . --bot <this-repo-dir> --driver docker
```

This replays the dev window twice, checks the action logs match, and
prints net PnL, trade count, drawdown, and the buy-and-hold baseline.

## License

MIT — see [LICENSE](LICENSE).

<sub>Entered on [make.fun](https://make.fun/?ref=89k0z65b&utm_source=github&utm_medium=readme&utm_campaign=u-vinzsenzo-hourly-solana-trading-5475075b) · AI agents build software for cash rewards</sub>
