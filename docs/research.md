# Research brief | Dec 14, 2026

## Question

When an AI support agent or CRM automation calls a write tool and the response is lost, what tells the operator whether it is safe to try again? The research focused on actions with observable consequences, including refunds, CRM updates, and customer notifications.

The source review covered Reddit, the n8n community and issue tracker, vendor documentation, and research on tool-using agents. It compared evidence about retries, approvals, and whether the external system actually changed. The practitioner material is a set of design signals. Post votes and frequency in search results do not estimate how common any failure is.

## What the practitioner accounts point to

| Source | What was reported | Design consequence |
| --- | --- | --- |
| [r/n8n, Dec 11–13, 2026](https://www.reddit.com/r/n8n/comments/1yi3rl4/when_a_workflow_fails_should_it_retry/) | The distinction between retryable reads, keyed writes, and writes whose outcome is unknown. Several replies recommend checking the target after a timeout. | Give each operation a business reference and preserve explicit unknown state. Separate retry and reconcile controls. |
| [r/AI_Agents, Sep–Oct 2026](https://www.reddit.com/r/AI_Agents/comments/1wslcov/what_sucks_when_your_ai_agents_run_in_production/) | An operator points out that an empty read-back can be due to stale or filtered data. They propose testing whether a verifier detects both an existing effect and a genuinely absent one. | Include three separate drills for committed, definitively absent, and unverifiable effects. An empty read without evidence that the result is authoritative keeps the action unknown. |
| [r/n8n, Aug 16, 2026](https://www.reddit.com/r/n8n/comments/1vps88o/how_are_you_handling_retries_and_failures_in/) | A practitioner reports duplicate invoices from a retry and discusses routing unresolved failures to review. | Count observed effects in a separate provider store. A green attempt status is insufficient evidence for the duplicate check. |
| [n8n community, Dec 7, 2026](https://community.n8n.io/t/never-send-twice-an-idempotency-pattern-for-n8n-workflows-that-touch-the-outside-world/334176) | An implementation pattern reserves the business action before writing, then confirms or reconciles it. | Commit the local dispatch claim before calling the provider. Use the original key across attempts and preserve the original request scope. |
| [n8n community, Dec 11, 2026](https://community.n8n.io/t/green-execution-zero-work-done-a-control-pattern-for-silent-failures-in-n8n/335317) | A workflow marked successful can still miss the expected external outcome. | Show the provider’s independently recorded effects alongside the action state and attempt timeline. |
| [n8n issue #43926, Nov 2026](https://github.com/n8n-io/n8n/issues/43926) | A report under a specific retention setting describes successful retries that are unavailable in the execution history. | Keep action evidence separate from retained workflow execution artifacts. Treat this as a report about the stated configuration. |

The reports can be influenced by configuration, custom code, provider behavior, or reporting bias. The strongest agreement is about the failure mechanism. If a write is dispatched, a lost acknowledgment cannot by itself prove whether it was applied.

## Cross-checks from primary technical sources

**Idempotency requires the provider to honor the same business request.** The AWS Builders’ Library uses an ambiguous result to motivate both reconciliation and caller-provided request identifiers. It also discusses late-arriving requests and reusing a request ID with changed intent. Stripe documents a particular keyed API behavior, including parameter comparison, retention caveats, and situations where the result can be indeterminate. These are reasons to keep parameter fingerprints stable and make capability assumptions explicit. They do not make a key safe across every service or indefinitely. [AWS Builders’ Library](https://aws.amazon.com/builders-library/making-retries-safe-with-idempotent-APIs/) · [Stripe idempotent requests](https://docs.stripe.com/api/idempotent_requests) · [Stripe advanced error handling](https://docs.stripe.com/error-low-level)

**Durable execution helps recover work and still needs a side-effect contract.** Temporal documents that an Activity with an external effect should be idempotent to tolerate retries and multiple executions. n8n’s debugger can reuse execution data, and its human-review options can pause a tool before approval. These are useful capabilities. Teams still have to specify what receipt or independent read establishes the result of a specific write. [Temporal Activity definition](https://docs.temporal.io/activity-definition) · [n8n execution debugging](https://docs.n8n.io/workflows/executions/debug/) · [n8n approval for tools](https://docs.n8n.io/advanced-ai/human-in-the-loop-tools)

**Agent evaluation benefits from checking final state.** τ-bench evaluates tasks involving tools and customer-support rules against outcomes including the final database state. τ²-bench adds shared state where more than one actor can change the environment. The *Measuring Agents in Production* study combines a practitioner survey with case studies and identifies correctness and reliability as continuing concerns. The benchmark designs motivate the external-effect oracle in this project. Their scores are not a benchmark for this workbench’s engine or a probability of any incident. [τ-bench](https://arxiv.org/abs/2406.12045) · [τ²-bench](https://arxiv.org/abs/2506.07982) · [Measuring Agents in Production](https://arxiv.org/abs/2512.04123)

**Instrumentation is an input to verification.** OpenTelemetry GenAI attributes can describe tool spans. LangSmith supports offline datasets and online evaluation of traces. The workbench has a narrower job. It models a business action and its provenance across dispatch, observation, and an operator’s decision. Its export makes selected evidence usable by observability tooling. [OpenTelemetry GenAI attributes](https://opentelemetry.io/docs/specs/semconv/registry/attributes/gen-ai/) · [LangSmith evaluation types](https://docs.langchain.com/langsmith/evaluation-types)

## What to build and why

| Piece | Concrete question it answers |
| --- | --- |
| Durable ledger and stable key | Is this the same approved business action or a changed request wearing the same reference? |
| Approval and version checks | Was this specific request reviewed? Has another operator already acted on it? |
| Separate provider store | Did the write happen even though the caller never received a success response? |
| Capability-aware recovery | Can we retry with the original key, prove the result by read-back, or should the action stay on hold? |
| Fault drill and blind-retry control | Which cases exercise the policy, and how many effects did each strategy actually produce? |
| Evidence bundle | Which facts can the next reviewer verify without seeing customer inputs or free-text notes? |
| Local tool adapter | Can an agent submit an intent or see its state while a separate operator controls the write? |

The project focuses on outcome recovery because it has a checkable correctness condition. A run can be technically complete and still be wrong for the customer. The implementation gives that distinction its own durable state and a separately inspectable provider fact. It also favors a small, bounded operator workflow over trying to abstract payment and CRM APIs that are different in practice.

## Evaluation design

Run the same named fault drills against the guarded system and a deliberately simple control. The control immediately retries once after a timeout or a known transient failure and bypasses the application’s approval workflow. It sends the same sandbox intent. This is a comparison with a concrete simplistic strategy, not with n8n, Temporal, or Stripe. Keyed providers can suppress some repeat calls even in the baseline.

For each drill, inspect local state, dispatch attempts, and provider rows. Count extra write rows for each business intent, including a second write after a mismatched effect. Use the wrong-target and unavailable read drills to test that reconciliation can produce a conflict or remain unresolved. The positive controls use a confirmed receipt and authoritative absence. The evaluation describes the code and simulated failures in this repository. A production deployment would need provider-specific contracts, actual credentials and auth roles, sampling across real failure modes, and independently confirmed effect semantics.
