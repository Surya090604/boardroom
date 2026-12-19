# Boardroom

Give an AI company one goal. Boardroom's CEO hires free, open-source Claude skills as departments, gives each one a usage budget, checks their work, and hands you a board report.

Runs on the Claude plan you already have through Claude Code. No API key, no paid services, no hosting.

**Status:** Phase 0. Testing how usage budgets behave on a Claude Pro plan.

## Phase 0: budget test

Needs Node 18+ and Claude Code signed in with your Claude plan (not an API key).

```bash
npm run budget-test        # or: node spike/budget-test.mjs --rounds 3
```

It runs 3 small tasks a few times with turn caps, then writes `spike/results/summary.md`. Run `/usage` in Claude Code before and after and note the change.

## License

MIT
