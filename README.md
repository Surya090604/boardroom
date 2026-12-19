# Boardroom

Give an AI company one goal. Boardroom's CEO hires free, open-source Claude skills as departments, gives each one a usage budget, checks their work, and hands you a board report.

Runs on the Claude plan you already have through Claude Code. No API key, no paid services, no hosting.

**Status:** Phase 0. Testing how usage budgets behave on a Claude Pro plan.

## Phase 0: budget test

Needs Node 18+ and Claude Code signed in with your Claude plan (not an API key).

```bash
npm run budget-test        # or: node spike/budget-test.mjs --rounds 2
```

It runs 4 small tasks per round, then writes `spike/results/summary.md`. Run `/usage` in Claude Code before and after and note the change.

### What we learned so far

- Each headless job costs about 0.7% of a Pro 5-hour window, and most of that is the fixed cost of starting Claude Code (about 25k to 90k cached tokens).
- `--max-turns` does not hold: a job capped at 3 turns ran 11 and wrote all 10 files.
- So Boardroom uses its own caps: a PreToolUse hook (`spike/cap-hook.mjs`) that denies calls once a department is out of allowance, with the runner killing the process at the first denial (the hook's own `continue: false` did not end the session), and a watchdog that reads the live event stream and kills the process when the limit-th call is announced.
- Result (run 4): the hook held every time (3 files, 1 denial, run ended). The watchdog alone can overshoot by a batch, because Claude can announce several calls at once and they start before the kill lands, so it's a backstop only.
- Killed runs send no final usage, so the test rebuilds it from streamed usage and the session transcript.

## License

MIT
