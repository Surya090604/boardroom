# Boardroom

**Give an AI company one goal. Watch it hire, spend, ship and report like a startup, on the Claude plan you already have.**

You're the board. Claude is the CEO. It writes a charter, hires up to 3 departments from free open-source Claude skills, gives each a credit budget, runs work cycles, moves credits to whoever ships, and hands you a board report where every claim is checked against a real file.

- **Free.** Runs on your Claude plan through Claude Code. No API key, no paid services, no hosting, no database.
- **Budgets that hold.** Each department runs as its own `claude -p` process. A hook checks every tool call before it runs, and the run ends at the first call over its allowance. That's the real gate, and it held every time in testing on Claude Pro. A watchdog on the live output is a backstop in case the hook ever doesn't fire. It can overshoot by one batch of calls.
- **Receipts or it didn't happen.** Tasks only count when the file exists and was written that cycle. Failures show up in the board report.
- **Built from the best free skills.** Departments are staffed by skills from [anthropics/knowledge-work-plugins](https://github.com/anthropics/knowledge-work-plugins), [coreyhaines31/marketingskills](https://github.com/coreyhaines31/marketingskills), [alirezarezvani/claude-skills](https://github.com/alirezarezvani/claude-skills), [obra/superpowers](https://github.com/obra/superpowers) and [garrytan/gstack](https://github.com/garrytan/gstack). Boardroom installs nothing for you and copies none of their files.

## Install

Needs Node 18+ and Claude Code signed in with your Claude plan.

```bash
npx skills add Surya090604/boardroom -a claude-code
```

Or copy `skills/boardroom/` into `~/.claude/skills/boardroom/` (or `.claude/skills/boardroom/` in a project).

Optional: install the skills the CEO hires. Run `node skills/boardroom/scripts/boardroom.mjs roster` for the list and install commands. Departments still work without them.

## Use

In Claude Code, in the folder you want the company to live in:

```
/boardroom launch a booking app for dentists
```

The CEO proposes a charter, org and budget split. You approve once. Then it runs a cycle, verifies the work and writes:

- `company/board/report-cycle-N.md`: the board report
- `company/hq.html`: the HQ dashboard (open it in a browser)
- `company/standups/`, `company/ledger.jsonl`, `company/artifacts/<department>/`

## Credits and your Claude plan

1 credit = 1 cent of list-price usage, as Claude Code reports it. Nothing is billed; credits measure how much of your plan's usage a department takes.

Measured on Claude Pro (Dec 2026): one department run costs about 0.7% of a 5-hour usage window, mostly the fixed cost of starting Claude Code. The default budget of 300 credits is about 15 runs, roughly 10% of a window. If the plan's limit is hit, the company pauses and resumes on the next cycle.

## Safety

Departments get `Read, Write, Edit, Glob, Grep, WebSearch, WebFetch, Skill` and nothing else: no shell, so they can't send, post, deploy or spend. They can only write inside `company/artifacts/<department>/` unless the CEO hires them with `--write-anywhere` (Engineering).

## Develop

```bash
npm test             # unit tests with a fake claude, free
npm run budget-test  # Phase 0 cap test on your real plan (uses a little usage)
```

## License

MIT. Skills Boardroom hires keep their own licenses (MIT or Apache-2.0).
