# DingDawg Loop Protocol

An MCP server for registering a described agent loop, manually evaluating one
cycle, and retaining local loop records.

## What it delivers

- Stores a loop name, schedule text, action description, and risk tier locally.
- Manually evaluates a registered loop through a local governance gate.
- Records the gate decision and outcome locally.
- Lets an operator list, pause, resume, and inspect loop records.

The current release does not run a scheduler or execute the business action
described by a loop. `execute_loop` evaluates and records the loop; the
customer's separate system remains responsible for any email, API call, file
change, payment, or other external action.

## Install

```bash
npx dingdawg-loop
```

```json
{"mcpServers":{"dingdawg-loop":{"command":"npx","args":["dingdawg-loop"]}}}
```

## Tools

| Tool | Outcome |
|---|---|
| `register_loop` | Stores a local definition; its schedule is not automatically run. |
| `execute_loop` | Manually evaluates a loop and records the result; it does not perform the described external action. |
| `list_loops` | Returns locally stored loop summaries. |
| `pause_loop` / `resume_loop` | Changes whether manual evaluation is allowed. |
| `loop_audit` | Returns locally stored evaluation history. |

The package does not custody money, authorize a payment, sign for a customer,
or replace a customer-controlled scheduler, approval process, or source-system audit trail.

## Deterministic public contract

The [public ICM contract](./icm/ROUTER.md) gives agents a small, versioned
boundary for observable tools and limits without disclosing MiLA prompts, model
routing, policy mechanics, credentials, or infrastructure.

```bash
npm run build
npm run icm:check
```

## License

MIT — see [LICENSE](LICENSE).
