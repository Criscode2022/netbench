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
apps/api   NestJS, one engine   ◄────  apps/eve-agent   Eve and three subagents
    │      per session          tools     │
    ▼                                     ▼
packages/engine                        Bionic (local model)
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

## Run it

You need Node 24. No account, key or database is required.

```bash
npm ci
npm run dev        # web on http://localhost:4200, API on :3001, Eve on :4010
```

Without a database, accounts and labs live in memory. The lab works without a model too; only Eve needs one. It expects [Bionic](https://lmstudio.ai), LM Studio's app, on `127.0.0.1:1235` serving `qwen4-35b-a3b-gsq-rco`. To use another address or model there, copy `.env.example` to `.env` and set `EVE_BIONIC_URL` and `EVE_MODEL`.

## Tests

```bash
npm test                             # both suites below
npm test -w @netbench/engine         # 64 tests: forwarding, CLI and every lab
npm test -w @netbench/api            # 77 tests: routes, accounts, sessions, Eve's tools, WebSocket
npm run build                        # type checks, then the production web build
```

GitHub Actions runs the type checks, both suites and the builds on every push, and the API is deployed only if both suites pass. The web app has no automated tests yet and is checked by hand in a browser.

## Stack

TypeScript · Angular 22 (zoneless, signals) · NestJS 11 · [eve](https://www.npmjs.com/package/eve) · Bionic · Postgres on Neon · Tailwind CSS 4 · Vitest

## Documentation

There are 20 documents in [`docs/`](docs/README.md), in Spanish. Good places to start: [the overview](docs/01-overview.md), [the engine](docs/17-engine.md), [the labs](docs/19-curriculum.md), [the commands](docs/20-commands.md) and [the decisions behind it](docs/09-decisions.md). Deployment is in [the runbook](docs/08-deploy.md).

**Continuing this repo, as a person or a coding agent:** read [HANDOFF.md](HANDOFF.md) before changing code. It covers the architecture, the Basic, mobile and desktop interface modes, Eve, the deploy addresses, and what not to break.

## License

The code is under the [MIT License](LICENSE).
