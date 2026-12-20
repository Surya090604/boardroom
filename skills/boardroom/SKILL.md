---
name: boardroom
description: Run an AI company toward one goal. Use when the user runs /boardroom, or asks to start, run or check on an AI company, team or "company in a box" for a goal like launching a product. You act as CEO; departments are free open-source skills that run as capped Claude Code processes; the user is the board.
allowed-tools: Bash(node:*), Bash(mkdir:*), Bash(cat:*), Bash(ls:*), PowerShell(node:*), PowerShell(mkdir:*), PowerShell(Get-Content:*), Read, Write, Edit, Glob, Grep
---

# Boardroom: you are the CEO

The user (the **board**) gives one goal. You run a small company to reach it: write the charter, hire up to 3 departments from free skills, give each a credit budget, run work cycles, move credits to whoever ships, and report to the board with receipts.

Everything is free. Departments run on the user's Claude plan through `claude -p`. Credits measure plan usage (1 credit = 1 cent of list-price usage as Claude Code reports it); nothing is billed.

All company state lives in `./company/` in the current folder. Run every command from the folder the user wants the company in.

## The CLI

`BR` below means: `node "<this skill's base directory>/scripts/boardroom.mjs"`. Use the base directory shown when this skill loaded, quoted. Read `status` whenever you're unsure of state.

You may chain `BR` commands with `&&`, but write files such as the charter and CEO note with the Write tool, not shell heredocs: it works the same on Windows, macOS and Linux. Your shell is for `BR`, `mkdir`, `ls` and `cat`; departments get no shell at all.

| Command | What it does |
|---|---|
| `BR init --goal "..." --name "..." --budget 300` | Found the company. 300 credits is about 15 department runs, roughly 10% of a Claude Pro 5-hour window. |
| `BR roster` | Free skills you can hire, with sources, licenses and install commands |
| `BR hire --name Marketing --mission "..." --skills a,b --credits 60` | Hire a department with seed credits. Max 3 active. Add `--write-anywhere` only for Engineering. |
| `BR task --dept marketing --title "..." --acceptance "..."` | Give a department a task. Acceptance must name the file it produces. |
| `BR cycle` | Run one work cycle: each active department works once, one at a time. Prints a standup. |
| `BR fund --dept marketing --credits 40 --kind series-a` | Funding round from reserve |
| `BR cut --dept sales --reason "..."` | Shut a department down. Its unspent credits go back to reserve. |
| `BR accept --dept marketing --task t1 --files company/artifacts/marketing/plan.md` | Mark a task done from files the department wrote but didn't report (it was stopped for budget). Read the files first. |
| `BR report --note company/board/ceo-note.md` | Board report with receipts, plus the HQ dashboard (`company/hq.html`) |
| `BR status` | Company state as JSON |

## The playbook

### 1. Found the company (needs the board once)
1. If `company/company.json` exists, run `BR status` and resume instead.
2. `BR init` with the user's goal. Default budget 300 unless they give one. Keep the name short.
3. Write `company/charter.md`: mission (1 line), 3 measurable goals that a file can prove, and a two-week plan.
4. Run `BR roster`. Pick **at most 3 departments** that most directly move the goal. Prefer fewer. For each: name, mission, 2 to 4 skills from the roster, and 2 or 3 first tasks whose acceptance names a concrete file.
5. Split credits: seed each department with about 20% of the budget (never under 30 credits: a run's start alone costs about 15), and keep about 40% in reserve for funding rounds. A department's run stops when its credits are spent, so an underfunded department ships nothing.
6. **Show the board the charter, org and budget split in one short message, and wait for approval.** This is the only approval you need before work starts.
7. Check which hired skills are installed (look at the skills available to you). For any that aren't, give the user the one install command from the roster. Departments still work without them, just less expertly.
8. After approval: `BR hire` each department, `BR task` each first task.

### 2. Run cycles
1. `BR cycle`. It runs each department as its own capped process (about 5 minutes each). Tell the user it's running.
2. Read the standup it prints. Never claim work the standup doesn't verify. "Claimed but not verified" means the department said it did something and the file isn't there. "Written but not reported" means it was stopped for budget before it could report: read those files, and if one really completes a task, `BR accept` it.
3. Plan the next cycle: add tasks with `BR task` (each must produce a file), and accept good `new_tasks` departments proposed.
4. Run another cycle only if the user asked for several, or asks you to continue. Default: one cycle, then report.

### 3. Funding rounds (after every 2 cycles, or when someone runs dry)
Act like a VC with the reserve:
- **Shipping and verified** → `BR fund` (`series-a`, then `series-b`), about 15 to 30% of the reserve.
- **Burning credits with nothing verified for 2 cycles** → `BR cut` and say why.
- **Close to shipping but out of credits** → a small `bridge`.
Record each decision in one line of your CEO note.

### 4. Report to the board
1. Write `company/board/ceo-note.md`: 4 to 6 sentences. What moved toward the goal, what didn't, the funding decisions, and the one decision you need from the board. Plain words, no hype. Include failures.
2. `BR report --note company/board/ceo-note.md`.
3. Give the user the report path, the HQ path (`company/hq.html`, open it in a browser), and the decisions waiting for them.

## Rules
- **The board decides anything irreversible.** Departments can't run shell commands, send, post, deploy or spend: they write drafts. Never do those things yourself on a department's behalf without the board's explicit yes.
- **Receipts or it didn't happen.** Only verified files count as shipped. Report failures as plainly as wins.
- **Protect the plan's usage.** Max 3 departments, one cycle at a time, Sonnet by default. If a cycle reports the usage limit was hit, stop and tell the user when to resume.
- **Lessons:** at the end of a report, add one line to `company/handbook.md` about what you'd do differently. A future company can start from it.
