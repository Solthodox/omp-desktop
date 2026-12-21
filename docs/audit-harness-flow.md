# Web3 audit harness: proposed architecture and flow

**Design proposal, not implementation status.** The local coordinator alone admits commands, commits state, and enforces revision and permission checks. A human approves scope, assignments, property execution, evidence dispositions, and report release. Agents and subagents submit read-only review observations. This design does not include autonomous offensive execution, exploit generation, or vulnerability reproduction.

**Legend.** Blue = coordinator, gate, or ordinary workflow step; orange = human approval or adjudication; green = committed/read-only data; violet = workspace, agent, or tool boundary; red = blocked or terminal exception. Solid arrows show normal command, result, or data flow; dashed arrows mark view queries, feedback, or exceptional transitions. Panel numbers link the overview to the corresponding detail diagram. Scope or source drift marks dependent artifacts stale for new work; it does not rewrite history or old signed reports.

**State and trust contract.** One app-owned transactional store is authoritative. Checkout contents, scope proposals, prompts, worker submissions, and tool output are inputs, not authority. Every admitted job is bound to a canonical workspace, approved action, scope revision, source/dependency revision, and attempt ID. Prefer a monotonic run sequence and publish receipts with the same committed generation as findings. Present a newer pending or failed attempt separately. Digest-addressed artifacts are identities, not proof by themselves. Compatibility JSON/Markdown are imports or explicit exports, not another writer. No live network access, credentials, package installation, or arbitrary commands for the offline property runner.

**Open in Excalidraw:** import `audit-harness-flow.excalidraw` for an editable copy of these eight panels.

## 01 · Control and data planes

```mermaid
flowchart TB
  subgraph clients["Human and client surfaces"]
    operator{"Human auditor / maintainer"}
    omp["OMP security profile<br/>Native audit_* tools"]
    desktop["Desktop panel<br/>IPC adapter"]
    warui["War Room UI"]
    warserver["War Room server<br/>Authenticated local API"]
  end
  subgraph trusted["Local trusted control and data"]
    coord{"Local coordinator<br/>Scope + action gates<br/>Only writer"}
    store["App-owned SQLite<br/>Scope, revisions, jobs, receipts,<br/>findings, approvals, report drafts"]
    views["Read one committed generation<br/>Latest attempt shown separately"]
    logs["Digest-addressed artifacts<br/>Bounded logs and manifests"]
  end
  subgraph inputs["Untrusted workspace and tools"]
    repo["Checkout + scope.json<br/>Inputs, never authority"]
    isolated["Isolated analyzer / runner<br/>No store credentials"]
  end
  operator --> omp
  operator --> desktop
  operator --> warui
  warui --> warserver
  omp --> coord
  desktop --> coord
  warserver --> coord
  repo -->|"validate input"| coord
  coord -->|"bounded jobs"| isolated
  isolated -. "untrusted result" .-> coord
  coord -->|"atomic commit"| store
  store -->|"project"| views
  coord -->|"admit by digest"| logs
  views -. "query" .-> desktop
  views -. "query" .-> warserver
  views -. "query" .-> omp
  classDef human fill:#fff1d6,stroke:#b45309,color:#451a03;
  class operator human;
  classDef gate fill:#dbeafe,stroke:#1d4ed8,color:#172554;
  class coord gate;
  classDef data fill:#dcfce7,stroke:#15803d,color:#052e16;
  class views,store,logs data;
  classDef external fill:#f3e8ff,stroke:#7e22ce,color:#3b0764;
  class repo,isolated external;
  classDef normal fill:#eff6ff,stroke:#475569,color:#1e293b;
  class omp,desktop,warui,warserver normal;
```

Native tools and IPC/HTTP adapters use the same command/query contract. Human approval comes from an authenticated control surface, not a model flag. Compatibility reports or suites leave the app only through an explicit export.

## 02 · Stage lifecycle and feedback

```mermaid
flowchart TB
  scope{"Human approves scope and permitted actions"}
  recon{"03 · Publish sealed Recon"}
  plan{"Approve assignments"}
  lanes["04 · Read-only review lanes"]
  fizz["05 · Optional property conformance"]
  evidence{"06 · Evidence adjudication"}
  report{"07 · Draft and sign off"}
  stale["08 · Stale / cancel / timeout / error"]
  retry{"New scope, revision or bounded attempt"}
  gaps["Unmapped invariants / new questions"]
  scope --> recon
  recon --> plan
  plan --> lanes
  plan -->|"optional"| fizz
  lanes --> evidence
  fizz --> evidence
  evidence --> report
  evidence -. "request clarification" .-> gaps
  gaps -. "new revision" .-> recon
  recon -. "drift" .-> stale
  lanes -. "interrupted" .-> stale
  fizz -. "interrupted" .-> stale
  stale --> retry
  retry -. "if scope changed" .-> scope
  classDef human fill:#fff1d6,stroke:#b45309,color:#451a03;
  class scope,plan,evidence,report human;
  classDef gate fill:#dbeafe,stroke:#1d4ed8,color:#172554;
  class recon,retry gate;
  classDef data fill:#dcfce7,stroke:#15803d,color:#052e16;
  class gaps data;
  classDef err fill:#fee2e2,stroke:#b91c1c,color:#450a0a;
  class stale err;
  classDef normal fill:#eff6ff,stroke:#475569,color:#1e293b;
  class lanes,fizz normal;
```

Source and scope drift invalidate dependent Recon, assignments, evidence and draft report eligibility. New scope always needs approval; a source-only change under the same approved scope still requires fresh Recon and revision-bound approvals before work resumes.

## 03 · Recon and lane handoff

```mermaid
flowchart TB
  scope{"Confirmed workspace scope<br/>Canonical source + dependency manifest"}
  xray["X-ray style source inventory<br/>Components, actors, boundaries,<br/>entry points and dependencies"]
  slither["Reserve and run scoped<br/>Slither static analysis"]
  sr["Slither receipt<br/>Eligible vs checked, version,<br/>status and source revision"]
  failure["Skipped / partial / failed<br/>Keep reason and gap visible"]
  recon["Draft Recon snapshot<br/>Declared vs inferred invariants,<br/>proxy edges, coverage, unknowns"]
  check{"Publish gate<br/>Schema, citations, expected<br/>scope and source revisions"}
  stale["Blocked / stale draft<br/>No current handoff"]
  seal["Sealed, versioned snapshot<br/>Immutable revision and evidence IDs"]
  pack["Read-only lane handoff<br/>Assigned scope, components,<br/>references and unresolved gaps"]
  scope --> xray
  scope --> slither
  slither --> sr
  sr -->|"non-success"| failure
  xray --> recon
  sr -->|"attach receipt"| recon
  failure -. "record limitation" .-> check
  recon --> check
  check -->|"invalid or changed"| stale
  check -->|"validated"| seal
  seal --> pack
  classDef gate fill:#dbeafe,stroke:#1d4ed8,color:#172554;
  class scope,check gate;
  classDef data fill:#dcfce7,stroke:#15803d,color:#052e16;
  class sr,seal,pack data;
  classDef external fill:#f3e8ff,stroke:#7e22ce,color:#3b0764;
  class slither external;
  classDef err fill:#fee2e2,stroke:#b91c1c,color:#450a0a;
  class failure,stale err;
  classDef normal fill:#eff6ff,stroke:#475569,color:#1e293b;
  class xray,recon normal;
```

Recon captures actor privileges, external calls, asset flows, proxy/upgrade relationships and invariant provenance. A skipped/failed Slither receipt is an explicit limitation, not a clean result; publish readiness follows the approved policy for gaps. The handoff pins snapshot ID, allowed actions, components, invariant IDs and source references.

## 04 · Scoped review lanes

```mermaid
flowchart TB
  source["Sealed Recon handoff"]
  plan{"Human approves assignments<br/>Coordinator pins scope + revision"}
  roles["Lane A · Roles and privileges<br/>Read-only source review"]
  acct["Lane B · Accounting and invariants<br/>Read-only spec conformance"]
  deps["Lane C · Interfaces and dependencies<br/>Read-only boundary review"]
  cov["Lane D · Coverage and assumptions<br/>Read-only review"]
  submit["Agents / subagents submit observations<br/>Source span, context, claim, uncertainty"]
  gate{"Ingest gate: current scope<br/>Evidence shape, dedupe, assignment"}
  reject["Reject / quarantine<br/>Reason and retry guidance"]
  board["Shared observation queue<br/>Not verified findings"]
  source --> plan
  plan -->|"read-only packet"| roles
  plan --> acct
  plan --> deps
  plan --> cov
  roles --> submit
  acct --> submit
  deps --> submit
  cov --> submit
  submit --> gate
  gate -->|"out of scope / stale"| reject
  gate -->|"admitted"| board
  classDef human fill:#fff1d6,stroke:#b45309,color:#451a03;
  class plan human;
  classDef gate fill:#dbeafe,stroke:#1d4ed8,color:#172554;
  class gate gate;
  classDef data fill:#dcfce7,stroke:#15803d,color:#052e16;
  class source,board data;
  classDef external fill:#f3e8ff,stroke:#7e22ce,color:#3b0764;
  class roles,acct,deps,cov external;
  classDef err fill:#fee2e2,stroke:#b91c1c,color:#450a0a;
  class reject err;
  classDef normal fill:#eff6ff,stroke:#475569,color:#1e293b;
  class submit normal;
```

The coordinator dispatches only human-approved read-only assignments. Packets cannot grant execution or state-write permissions. A lane submits a coverage note or a cited observation; it does not change severity, provenance or scope.

## 05 · Fizz conformance and human triage

```mermaid
flowchart TB
  inv["Published invariant + source/spec citation"]
  draft["Draft normative property<br/>Preconditions, fixtures, assertion,<br/>expected behavior and non-vacuity"]
  approve{"Human approves exact<br/>spec + fixture + suite digests"}
  refuse["Request revision / leave unmapped"]
  reserve{"Reserve run sequence<br/>Check scope, revisions and approval"}
  stage["Stage test/fizz and fizz_data<br/>Isolated scratch, never auto-export"]
  run["Echidna on approved offline fixtures<br/>Pinned tools, bounded budget<br/>No secrets or live network"]
  receipt["Property receipt<br/>IDs, digests, toolchain, seed,<br/>budget, valid calls, status and log"]
  exception["Stale / cancelled / timeout / error<br/>No current verification claim"]
  triage{"Human triage<br/>Pass within budget, mismatch,<br/>no valid calls, partial"}
  observe["Conformance observation<br/>No automatic promotion or refutation"]
  rework["Clarify spec or fixture<br/>New revision and approval"]
  inv --> draft
  draft --> approve
  approve -->|"not approved"| refuse
  approve -->|"approved"| reserve
  reserve -->|"current"| stage
  reserve -. "blocked" .-> exception
  stage --> run
  run --> receipt
  run -->|"interrupted"| exception
  receipt --> triage
  exception -. "reason only" .-> triage
  triage -->|"send to evidence review"| observe
  triage -->|"inconclusive"| rework
  rework -. "new draft" .-> draft
  classDef human fill:#fff1d6,stroke:#b45309,color:#451a03;
  class approve,triage human;
  classDef gate fill:#dbeafe,stroke:#1d4ed8,color:#172554;
  class reserve gate;
  classDef data fill:#dcfce7,stroke:#15803d,color:#052e16;
  class inv,receipt,observe data;
  classDef external fill:#f3e8ff,stroke:#7e22ce,color:#3b0764;
  class stage,run external;
  classDef err fill:#fee2e2,stroke:#b91c1c,color:#450a0a;
  class refuse,exception err;
  classDef normal fill:#eff6ff,stroke:#475569,color:#1e293b;
  class draft,rework normal;
```

Start with Echidna on approved offline synthetic or normative fixtures. No automatic worktree exports; Medusa can later implement the same receipt contract without implying comparable coverage. With no valid calls, the result is inconclusive. A pass within budget never proves safety. A changed property, fixture, suite or source revision requires fresh review and approval.

## 06 · Evidence review, cite-check and refutation

```mermaid
flowchart TB
  obs["Review-lane observation"]
  prop["Fizz conformance observation"]
  static["Slither observation + receipt"]
  admit{"Evidence admission<br/>Scope, current revision and digest"}
  cite{"Deterministic cite-check<br/>Exact source span and file digest"}
  review{"Human adjudication<br/>Assess claim, limitations and impact"}
  more["Needs evidence<br/>Return a bounded review request"]
  refute["Refuted with reason and cited evidence<br/>Reopen only on new evidence"]
  accept["Reviewed finding<br/>Provenance cap and approval recorded"]
  hold["Inconclusive / stale<br/>Keep history; no promotion"]
  obs --> admit
  prop --> admit
  static --> admit
  admit -->|"missing or stale"| more
  admit -->|"eligible"| cite
  cite -->|"matched"| review
  cite -. "mismatch" .-> more
  review -->|"needs evidence"| more
  more -. "read-only follow-up" .-> obs
  review --> refute
  review --> accept
  review --> hold
  refute -. "new evidence only" .-> admit
  classDef human fill:#fff1d6,stroke:#b45309,color:#451a03;
  class review human;
  classDef gate fill:#dbeafe,stroke:#1d4ed8,color:#172554;
  class admit,cite gate;
  classDef data fill:#dcfce7,stroke:#15803d,color:#052e16;
  class obs,prop,static,refute,accept data;
  classDef err fill:#fee2e2,stroke:#b91c1c,color:#450a0a;
  class more,hold err;
```

Cite-check validates source location and identity, not the truth of a claim. Human review resolves competing evidence and impact. A refutation stays tied to its original evidence and can only reopen with new evidence; revision drift never promotes a claim.

## 07 · Report draft, sign-off and export

```mermaid
flowchart TB
  snapshot["Single committed generation<br/>Reviewed findings and admitted receipts"]
  draft["Build report draft<br/>Citations, limits, coverage and gaps"]
  gate{"Release checks<br/>Current scope, evidence, redaction,<br/>recipient and export target"}
  review{"Human sign-off on exact draft"}
  fix["Return to evidence review<br/>or revise draft"]
  history["Record approved digest and version"]
  export{"Explicit export only<br/>No automatic external submission"}
  snapshot --> draft
  draft --> gate
  gate -->|"stale / missing evidence"| fix
  gate -->|"eligible"| review
  review -->|"changes requested"| fix
  fix -. "new reviewed revision" .-> draft
  review -->|"signed"| history
  history -->|"separate authorization"| export
  classDef human fill:#fff1d6,stroke:#b45309,color:#451a03;
  class review human;
  classDef gate fill:#dbeafe,stroke:#1d4ed8,color:#172554;
  class gate,export gate;
  classDef data fill:#dcfce7,stroke:#15803d,color:#052e16;
  class snapshot,history data;
  classDef err fill:#fee2e2,stroke:#b91c1c,color:#450a0a;
  class fix err;
  classDef normal fill:#eff6ff,stroke:#475569,color:#1e293b;
  class draft normal;
```

Reports cite only admitted evidence for the frozen generation and distinguish reviewed claims from unverified observations and unavailable coverage. Sign-off binds the exact draft digest. External delivery is separate from export and never implied.

## 08 · Exceptions, recovery and stale propagation

```mermaid
flowchart TB
  attempt{"Reserve monotonic attempt ID<br/>Bind scope + source revision"}
  running["Pending / running<br/>Previous committed view retained"]
  verify{"Pre-commit revision + authority gate"}
  stale["Stale / superseded / blocked<br/>No findings or promotion committed"]
  cancel["Cancelled / timed out<br/>Stop runner; keep reason"]
  fail["Build / tool / validation error<br/>Partial or failed; no success claim"]
  commit["Atomic committed generation<br/>Receipt + eligible observations"]
  retry{"Fix blocker and reserve new attempt<br/>Reapproval if inputs changed"}
  history["Retain historical receipts<br/>Show latest attempt separately"]
  attempt --> running
  running -->|"completed"| verify
  running --> cancel
  running --> fail
  verify -->|"changed"| stale
  verify -->|"current"| commit
  cancel --> history
  fail --> history
  stale --> history
  history -->|"manual retry"| retry
  retry -. "new attempt" .-> attempt
  classDef human fill:#fff1d6,stroke:#b45309,color:#451a03;
  class retry human;
  classDef gate fill:#dbeafe,stroke:#1d4ed8,color:#172554;
  class attempt,verify gate;
  classDef data fill:#dcfce7,stroke:#15803d,color:#052e16;
  class commit,history data;
  classDef err fill:#fee2e2,stroke:#b91c1c,color:#450a0a;
  class stale,cancel,fail err;
  classDef normal fill:#eff6ff,stroke:#475569,color:#1e293b;
  class running normal;
```

Cancellation, deadlines and errors produce terminal or partial receipts, not successful verification. Late results cannot alter current state. Retry reserves a fresh ID after correcting the blocker; obsolete artifacts remain available for history.
