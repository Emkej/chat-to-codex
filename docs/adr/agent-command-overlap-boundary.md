# ADR: Agent and command overlap boundary

- **Status:** Accepted by the owner on 2026-11-23
- **Scope:** CHANGE-019, broker-owned approved commands and agent turns

## Decision

An agent turn and a broker-owned command must not overlap on the same resolved
worktree while the command's normal execution and output capture remain active.
After the command leader closes, both output streams reach EOF, and its terminal
receipt is durable, the reservation can be released. A command that deliberately
detaches a descendant or redirects its output can leave that descendant running
after this point; such descendants are outside this overlap guarantee.

Interrupted commands and commands whose state is uncertain after a broker restart
keep their target reserved until a local operator explicitly verifies that the
command and its descendants are inactive. If command recovery is unavailable,
agent starts fail closed. Agent turns likewise retain their own reservation when
their completion is uncertain.

## Rationale and consequences

Linux process exit and pipe EOF do not prove that detached descendants exited.
The current WSL environment does not provide the broker a writable cgroup root
for stronger process containment. Requiring manual verification after every
successful command would add routine friction. The owner chose the narrower
guarantee, accepting the detached-descendant limitation. This does not constrain
external/manual edits, and it does not authorize automatic escalation or replay.
