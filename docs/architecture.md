# Architecture

```mermaid
flowchart LR
    W[Local workflow client] --> P[Propose or read action]
    M[Stdio tool client] --> P
    C[Operator console] --> A[Approve, dispatch, reconcile]
    P --> L[(Action ledger)]
    A --> L
    L --> R[Recovery controller]
    R --> S[Simulated provider]
    S --> D[(Provider effect ledger)]
    R --> E[Evidence and trace export]
    D --> E
    T[Fault drill runner] --> R
```

## Two independent records

The action ledger persists the intent, version, attempts, and event history before any dispatch. The provider simulator independently persists effects and receipts. In a timeout-after-write drill, a provider row can exist when the action ledger has only an unknown outcome. That distinction drives the controls, metrics, and tests.

The local database uses an atomic claim and versioned updates. A concurrent dispatch with a stale version cannot take another claim. The provider call runs outside that database transaction, so recovery never relies on a distributed transaction. The persisted lease bounds local uncertainty following interruption. An expired lease can be recovered to unknown and a late local callback is fenced by the action version. It remains possible that the provider has already completed or is still processing the old request.

## Recovery transitions

| From | Trigger | Result |
| --- | --- | --- |
| New refund | Proposal | Pending approval |
| New CRM update or notification | Proposal | Ready |
| Pending approval | Version-checked reviewer approval | Ready |
| Pending approval | Reviewer rejection | Rejected |
| Ready or retryable | Version-checked dispatch claim | In flight |
| In flight | Valid confirmed receipt | Applied |
| In flight | Confirmed non-application with budget | Retryable |
| In flight | Lost reply, ambiguous error, or lease recovery | Unknown |
| In flight | Explicit rejection or exhausted safe retries | Failed |
| Unknown | Authoritative matching read-back with receipt | Applied |
| Unknown | Authoritative absence of completed and pending effects | Retryable or failed when out of attempts |
| Unknown | Conflicting provider data | Conflict |
| Unknown | Unavailable, stale, or inconclusive read-back | Unknown |

An unknown action can also be replayed against the keyed capability profile while attempts remain. Real adapters need to confirm key retention and exact parameter binding. A failed keyed replay cannot erase the possibility that an earlier request applied. Key reuse within a different business request raises a local conflict rather than guessing which parameters should win.

## Agent boundary

The optional stdio adapter targets MCP 2025-11-25. It has only two tools, proposal and status, pointed to a fixed loopback HTTP host. It returns action ID and status metadata. The approval and dispatch commands are available to the trusted local console through the broader HTTP API. The bridge’s tool restrictions are not a substitute for host-level access control.

## Files

- `src/ledger.mjs`, `src/recovery.mjs`. Local persistence, policy and the state machine.
- `src/sandbox.mjs`, `src/drills.mjs`. Independent provider state, deliberate failure behaviors, and guarded-versus-blind comparisons.
- `src/evidence.mjs`. Field-allowlisted evidence, optional OTLP serialization, and offline benchmark report.
- `src/http.mjs`, `public/`. Loopback API and the interactive console.
- `workbench.mjs`, `mcp.mjs`. CLI and optional stdio adapter.
- `test/`. Restarts, concurrent dispatch, late acknowledgments, conflicts, simulator effects, HTTP, exports, and tool boundaries.

The guarded and control branches run on independent sandbox data. The benchmark counts extra provider writes within each intent and checks explicit expected case outcomes. A receipt for a wrong target is a conflict rather than confirmation of the requested intent. The benchmark only evaluates the included faults.
