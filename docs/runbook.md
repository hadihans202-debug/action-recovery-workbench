# Operator runbook

## Start with a single drill

1. Open the Workbench and choose **Fault drills**.
2. Launch a case where a legacy provider writes before a timeout.
3. Check the action timeline. The action stays **unknown**, while the simulated provider ledger already contains a receipt.
4. Use **Reconcile**. The workbench reads independently from the provider store and records the receipt.
5. Try the unavailable read case. Use **Reconcile** again and confirm the case remains held. There is no safe legacy retry while the first write may still be pending.
6. Download the action evidence and confirm the recorded timeline, action tag, and effect count.

## Interpret the queue

| State | Next action |
| --- | --- |
| Pending approval | Review the exact action parameters. Approve or reject with an operator and reason. |
| Ready | Dispatch. A successful claim occupies the current action version. |
| In flight | Wait for completion. If the lease expired, recover to **unknown** and inspect the destination before any legacy retry. |
| Unknown | Reconcile. A genuinely keyed provider also allows bounded replay with the original key. |
| Retryable | The current provider facts establish non-application. Check the remaining attempts, then dispatch again. |
| Applied | Keep the verified receipt and move to the next business step. |
| Conflict | Investigate unexpected or competing destination effects. Resolve the real business record before designing any repair. |
| Failed or rejected | Inspect the timeline and address the cause. Create a corrected request under the appropriate business reference if the action genuinely changes. |

Only authoritative absence may move an unknown legacy action to retryable. Under this workbench’s adapter contract, authoritative absence establishes that the provider has neither a completed nor a still-pending write for the operation. A stale read, filtered list, delay, or unavailable API cannot supply it.

A recovered lease blocks the old worker from changing the local action state. It does not cancel a provider’s request. This is why recovery creates an **unknown** state.

## Save evidence

Download JSON to verify a bundle later, Markdown for a review handoff, or OTLP JSON for an observability tool. Export formats omit original destinations, amounts, requester names, and operator notes. Truncated tags link evidence within a bundle and are not guarantees of anonymity.

```sh
node workbench.mjs verify action-evidence.json
```

The checksum is a baseline for comparing bytes or content with a prior trusted digest. It does not sign the export.

## Connect a local workflow

The HTTP implementation is loopback only. To propose a synthetic action using a terminal:

```sh
curl -s http://127.0.0.1:3860/api/actions \
  -H 'Content-Type: application/json' \
  -d '{"tenant":"training","kind":"refund","reference":"case-582","provider":"legacy","target":"invoice-demo-84","amountMinor":1800,"scenario":"approval"}'
```

Reuse the same tenant, kind, reference, and parameters when replaying the proposal. A proposed refund waits for an operator. Submit changed amounts or destinations as separate business requests when they are genuinely distinct. A workflow retry is not a reason to mint a new reference.

User-facing workflow clients should supply a stable business ID from the upstream case or ledger. A changing workflow execution ID breaks deduplication across new runs. If running n8n on the same host using its native process, point a local HTTP Request node at the proposal API. Container networking is outside this loopback demo; do not expose the workbench as a network service to work around it.
