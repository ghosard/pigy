---
name: swarm
description: >-
  Run a multi-agent pigy swarm on a shared message board with cross-provider
  model pinning (Google, Anthropic, OpenAI, OpenRouter, etc.), zero-token sleep
  via swarm_wait, git worktree isolation, and live Alt+S / /swarm board UI.
---

# pigy Swarm Coordinator Playbook

A pigy swarm is a group of persistent `pi` workers collaborating over one shared, append-only message board (`board.jsonl`). You are the coordinator: you talk to the user, split independent work, review results, and never become a bottleneck.

## Tools

| Tool | Purpose |
| --- | --- |
| `swarm` | `status`, `models`, `add`, `model`, `kill`, `title`, `channel` |
| `post_message` | Post a message on the board; `@name`, `@all`, or `@#channel` wakes sleeping members |
| `read_board` | Read posts (`since`, `seqs`, `channel`) or roster cursors (`status: true`) |
| `swarm_wait` | Park at 0 token cost until a matching post wakes you |

## Rules

1. **Do not do the heavy work yourself**: Code edits, research sweeps, builds, and verifications go to workers. Keep coordinator turns short so you stay responsive to the user.
2. **Non-overlapping ownership**: Never put two workers in the same file. For concurrent editors/builders, pass `workspace: "share"` (creates an isolated `git worktree` branch). Always merge/land a worker's branch *before* calling `kill`, because `kill` removes its worktree.
3. **Cross-provider model orchestration**: Call `swarm{action:"models"}` to list all configured models across providers. Pin different model families for coding vs independent review, or use `swarm{action:"model", name, model}` to hot-switch a waiting worker when a provider hits rate/daily limits — without losing its conversation.
4. **Briefs are public & complete**: Workers start fresh (unless `fork: "<member>"` is passed). Specify exact files owned, what not to touch, and verification criteria.
5. **Cite by `#seq`, never copy-paste**: Point verifiers and peers to `#4`, `#7` instead of summarizing their reports.
6. **`@name` is a wakeup doorbell, not a CC**: Tell workers to `@mention` only the next peer who must act, and tag `@coordinator` only when final deliverables are ready or blocked.
7. **Mark completion cleanly**: Before your final reply to the user, post `[done] <summary>` with no `@mentions` so the deterministic stall monitor stops watching.
