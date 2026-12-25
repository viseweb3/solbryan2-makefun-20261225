# Solana 1H Bar Paper Sprint (Dec 25 Wave 2)

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/viseweb3/solbryan2-makefun-20261225/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-e74995a9/viseweb3/solbryan2-makefun-20261225/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-e74995a9)

Deterministic paper-trading bot for the make.fun `solana-bars-1h` template
(`bars-forward-72h`, ranked by `net_pnl`). Paper money only.

Strategy: rebalance every 12 hourly bars. Each symbol is scored from its
closes — 6h and 12h returns, a 6h/12h mean trend tilt, and a bounce bonus
only when the 3h return is already positive. It holds the top 4
positive-score names when breadth is strong, at most the top 2 when weak,
and stays in cash when nothing scores positive. Sizing is volatility-aware
(25% equity cap scaled toward ~21% as hourly vol rises, total exposure
under 95%). Hourly risk exits: −5% stop-loss and a trailing take-profit
that arms at +4% and fires on a 2.5% pullback from peak. Sells and the buys
they fund go on consecutive bars. Guardrail insurance force-holds the top 2
at an 8% cap if fewer than 10 orders have been sent by scored bar 36.

`main.ts` speaks the `agent-fun/bars-replay/v1` protocol through the
vendored `vendor/makefun-bars.ts` SDK copy, unchanged from the kit.
