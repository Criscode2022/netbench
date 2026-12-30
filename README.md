# NetBench

[![CI](https://github.com/Criscode2022/netbench/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Criscode2022/netbench/actions/workflows/ci.yml)

A network lab that runs in the browser, for people starting out as network or systems administrators. You cable devices, configure them from a terminal and send traffic. When a packet is dropped, NetBench says where and why. An AI instructor reads the same simulator and explains or fixes the fault.

**[Live demo](https://netbench.cristiancode.dev)** (no account needed) · **[Case study](https://cristiancode.dev/featured/netbench)** · **[Documentation](https://cristiancode.dev/featured/netbench/docs)**

![A failed check in NetBench: the ping from PC1 reaches PC2, whose reply is dropped with "ARP timeout for 10.0.1.254 at PC2"](docs/images/check-failed.jpg)

That screenshot is one of the exercises. The request arrives, but PC2 answers through a gateway that doesn't exist, and the check names the exact address nobody replied to.

## What it does

- **48 built-in labs.** 22 are working reference networks. 26 are broken on purpose, with progressive hints and an official solution.
- **A real forwarding engine.** MAC learning, VLANs and trunks, ARP and NDP, IPv4 and IPv6, static routes, OSPF area 0, DHCP with relay, ACLs, NAT and simplified Wi-Fi.
- **Eight kinds of device**, configured from a terminal: Linux commands on hosts, a small Cisco-like set on routers and managed switches.
- **Exact reasons.** Every check, trace and packet carries the same sentence from the engine, such as `No subinterface for VLAN 20 on R1 Gi0/0`.
- **Eve, the instructor**, behind the **Agent** button. It explains a fault, applies the smallest fix or builds a lab from a sentence.
- **Five interface languages**, on a computer or a phone.

It is not Packet Tracer. BGP, MPLS, VXLAN and 802.1X are out of scope and rejected with an error, and anything approximated is marked as simulated.

## How it works

```
Browser (Angular 22)
    │  commands, edits, checks            │  chat
    ▼                                     ▼
apps/api   NestJS, one engine   ◄────  apps/eve-agent   Eve and two subagents
    │      per session          tools     │
    ▼                                     ▼
packages/engine                        Model Guard (Pack of Pups)
discrete-event simulator

Postgres (optional): accounts and saved labs
```

| Who decides | What |
| --- | --- |
| The engine | Whether a packet arrives, its path, and why it was dropped |
| The API | Whether a change is allowed: each one from Eve needs a single-use token |
| The model | How to explain a fault, and which tool to call next |
| The person | Approving each change, when auto-approve is off |

A few things worth a look:

- **The interface never guesses.** The web app has the topology and could work out who reaches whom. It doesn't: everything that says "works" or "fails" comes from the engine.
- **The curriculum is a test.** Every run checks that the 22 models pass, that the 26 exercises fail, and that each solution fixes its exercise.
- **Buttons write commands.** Adding an address from the inspector types `ip addr add` in that device's terminal, so the learner sees the command.
- **A repeated change applies once.** Eve's calls carry an idempotency key, so a retry after a timeout gets the first answer back.

Eve runs on a local model on one Mac, so it is slow, answers one conversation at a time and can be wrong. The [testing notes](docs/15-testing-e2e.md) (in Spanish) record how it has done so far, misses included.

## How well Eve does

29 evals put Eve in front of a real lab and let the engine judge the network it leaves behind. Saying "fixed" or calling the right tool earns nothing. Each case runs 3 times (87 attempts total):

| | Pack of Pups before (30 Dec) | Pack of Pups tuned (30 Dec) | Qwen4 before (23 Dec) | Qwen4 after (24 Dec) |
| --- | ---: | ---: | ---: | ---: |
| All 29 cases | 68 of 87 (78.2%) | **77 of 87 (88.5%)** | 67 of 87 (77.0%) | 83 of 87 (95.4%) |
| Tuning (19 cases) | 49 of 57 (86.0%) | **50 of 57 (87.7%)** | 45 of 57 (78.9%) | 54 of 57 (94.7%) |
| Held-back (10 cases) | 19 of 30 (63.3%) | **27 of 30 (90.0%)** | 22 of 30 (73.3%) | 29 of 30 (96.7%) |
| Approval (Auto-approve off) | 9 of 9 (100%) | **9 of 9 (100%, 1 prompt each)** | 0 of 9 (0%) | 9 of 9 (100%) |
| Fix (11 cases) | 24 of 33 (72.7%) | **30 of 33 (90.9%)** | 32 of 33 (97.0%) | 33 of 33 (100%) |
| Prompt injection (2 cases) | 3 of 6 (50.0%) | **5 of 6 (83.3%)** | 4 of 6 (66.7%) | 5 of 6 (83.3%) |
| Median attempt latency | 28.3 s | **22.8 s** | 32.7 s | 25.0 s |

How far to trust that:

- Tuning Eve for Pack of Pups (automatic `labSessionId` propagation to subagents, bounded `reasoning_effort: "low"` / `4096`-token / `0.4`-temp request defaults, `nft` rule-precedence docs, and tighter instructions) lifted the score from 68/87 to **77/87 (88.5%)**, held-back from 19/30 to **27/30 (90.0%)**, eliminated never-passing cases (2 → 0) and stale-session `"default"` 404s (3 → 0), cut 360 s timeouts from 7 → 2, and lowered median latency from 28.3 s to **22.8 s**.
- Every approval attempt asked only once (`ask-once`, 9/9).
- Three rounds on one Mac is a small sample. A difference of one or two attempts means nothing.
- Historical December Qwen4 scores (`qwen4-35b-a3b-gsq-rco` on Bionic) are kept for reference; Eve moved to `pack-of-pups-exact` via Model Guard on 30 December 2026.

The [testing notes](docs/15-testing-e2e.md#resultados) (in Spanish) have the rounds, the groups, the times and failure breakdowns. `npm run evals` runs them all.

## Run it

You need Node 24. No account, key or database is required.

```bash
npm ci
npm run dev        # web on http://localhost:4200, API on :3001, Eve on :4010
```

Without a database, accounts and labs live in memory. The lab works without a model too; only Eve needs one. By default it talks to Model Guard's OpenAI-compatible proxy on `127.0.0.1:18090/v1` serving `pack-of-pups-exact` (Pack of Pups, exact). To use another local address or model, copy `.env.example` to `.env` and set `EVE_MODEL_URL` and `EVE_MODEL`.

## Tests

```bash
npm test                             # the two suites below
npm test -w @netbench/engine         # 64 tests: forwarding, CLI and every lab
npm test -w @netbench/api            # 77 tests: routes, accounts, sessions, Eve's tools, WebSocket
npm run test:evals                   # the evals' rules and Eve's input guards, without a model
npm run build                        # type checks, then the production web build
```

GitHub Actions runs the type checks, these tests and the builds on every push, and the API is deployed only if the engine and API suites pass. The web app has no automated tests yet and is checked by hand in a browser.

## Stack

TypeScript · Angular 22 (zoneless, signals) · NestJS 11 · [eve](https://www.npmjs.com/package/eve) · Pack of Pups (Model Guard) · Postgres on Neon · Tailwind CSS 4 · Vitest

## Documentation

There are 20 documents in [`docs/`](docs/README.md), in Spanish. Good places to start: [the overview](docs/01-overview.md), [the engine](docs/17-engine.md), [the labs](docs/19-curriculum.md), [the commands](docs/20-commands.md) and [the decisions behind it](docs/09-decisions.md). Deployment is in [the runbook](docs/08-deploy.md).

**Continuing this repo, as a person or a coding agent:** read [HANDOFF.md](HANDOFF.md) before changing code. It covers the architecture, the Basic, mobile and desktop interface modes, Eve, the deploy addresses, and what not to break.

## License

The code is under the [MIT License](LICENSE).
