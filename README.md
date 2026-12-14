# Action Recovery Workbench

A local operations console for agent and CRM writes that might have happened even though the caller got an error. Investigate a timed-out refund, CRM update, or notification, then explain why it can be retried, confirmed from a provider receipt, or held for review.

[Download the workbench](https://github.com/hadihans202-debug/action-recovery-workbench/releases/latest/download/Action-Recovery-Workbench.zip) · [Open the offline fault-drill report](https://github.com/hadihans202-debug/action-recovery-workbench/releases/latest/download/Action-Recovery-Fault-Drills.html)

![Recovery queue and action timeline](docs/console.png)

## Start here

The full workbench needs Node.js 24+ and uses its built-in SQLite. It has no application dependencies, API keys, or external accounts. Unzip the release, open a shell in the project directory, and run:

```sh
npm run demo
```

Open [http://127.0.0.1:3860](http://127.0.0.1:3860). To try the core recovery problem, select a legacy write whose response was lost. The queue shows **unknown** and the separate provider ledger shows one effect. Use **Reconcile** to confirm it from the provider. The unavailable read case stays unknown.

The standalone fault-drill report is a single HTML file. Download and open it in a browser without running the application.

## What it includes

- **Durable ledger.** An immutable intent is scoped to a tenant, action kind, and business reference. Repeating the same proposal reuses its state. Changing the request under the same reference produces a conflict.
- **Operator controls.** Refunds require a decision bound to the action’s current version. Dispatch claims are persisted before provider calls, and a lease can recover an interrupted worker to an explicit unknown state.
- **Independent provider simulator.** Provider effects use a separate SQLite database. A drill can commit an effect and lose the acknowledgment, deny the write, or return an inconclusive read. The simulator records what happened independently of the ledger’s disposition.
- **Fault drills.** Nine scenarios compare guarded recovery with a control that retries blindly after an ambiguous result. In the included suite, all nine guarded checks passed, with zero extra effects versus four for the control. See the [results screen](docs/drills.png) and [research brief](docs/research.md).
- **Evidence exports.** Download an action’s redacted Markdown or checksum-verifiable JSON, or export its event and attempt spans as OTLP JSON.
- **Local workflow and agent integration.** Submit an intent through HTTP or the stdio tool adapter. The tool adapter exposes proposal and status lookups. Operators approve and dispatch in the workbench.

## Use the tools

```sh
npm test
node workbench.mjs benchmark --format html --out fault-drills.html
node workbench.mjs serve --data ./data --seed
node mcp.mjs
```

The stdio bridge supports MCP 2025-11-25. Start the workbench separately, then configure the client command as `node` with the absolute path to `mcp.mjs`. Set `WORKBENCH_PORT` if you changed the port. The exposed tools are `propose_action` and `get_action_status`. [MCP lifecycle](https://ruby.sdk.modelcontextprotocol.io/client/lifecycle/)

For a local workflow, see the [HTTP example and operator runbook](docs/runbook.md). For precise control boundaries, directory structure, and state transitions, see the [architecture notes](docs/architecture.md).

## Data and scope

This is a local simulator for rehearsal and integration development. Use synthetic inputs. The workbench listens on loopback and the UI assumes one trusted operator process. The provider adapters are simulations. The UI approval name is a local audit annotation. Production use would require identity-backed authorization, vetted provider read-back and retention contracts, and a deployment boundary appropriate to the data.


## Rehearse your own recovery sequence

```sh
node workbench.mjs rehearse --file examples/lost-receipt.json --out rehearsal.json
```

Copy the sample and change the simulated provider, action or sequence. The plan accepts 1–30 steps using `dispatch`, `reconcile`, `approve` or `reject`. Approval and rejection need an `actor` and `reason`. For each step, assert the resulting `state`, send `attempts` and durable `effects`, or use `{"blocked":true}` to check that the transition was refused. Use a fault from the benchmark or set `scenario` to `success` for normal simulated delivery. Use synthetic targets and treat the report as you would any shared test fixture.

Use a different file for the rehearsal plan and report. JSON evidence verification checks the content structure as well as the checksum.

Each run starts with a fresh in-memory ledger and simulated provider. The JSON report includes observations up to the first mismatch plus the same checksummed evidence used by the console. Exit codes are 0 for all assertions passed, 1 for a mismatch and 2 for invalid input or an execution error.
