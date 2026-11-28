# @typeonce/effect-machine

## 0.48.0

### Minor Changes

- c2fb21b: Three names now say the same thing on every host. Behavior does not change.
  
  | Before                                                          | After              |
  | --------------------------------------------------------------- | ------------------ |
  | `Machine.Enqueue`                                               | `Machine.Commands` |
  | `RuntimeSnapshot` status `"error"`                              | `"failed"`         |
  | Invocation `type: "process"` of `Machine.invocationDefinitions` | `type: "logic"`    |
  | `MachineDocument.Invocation` `type: "process"`                  | `type: "logic"`    |
  
  `Machine.Commands` is the type of the `commands` argument of a transition, so the type now has the name of the value. A failed machine reads `"failed"` on `LocalMachine`, `AtomMachine`, and `ClusterMachine`, as `MachineFailedError` and the rejection reason `"MachineFailed"` already did. Replace `snapshot.status === "error"` with `snapshot.status === "failed"`. A local snapshot still carries the `Cause`, and a Cluster snapshot the failure as text. A state that invokes a `Logic` is now listed as `"logic"`, the name of the module, instead of `"process"`. Export saved machine documents and static sites again.
- 7d198dd: Align every caller-awaited `send` and `sendTo` operation with `MachineRef.send` so its error channel matches its runtime behavior.
  
  When a waiting caller sends an event that the receiving machine's event schema refuses, the call now fails with `MachineSchemaDecodeError` and leaves the receiving machine running across `LocalMachine`, `AtomMachine`, and `ClusterMachine`. This applies to:
  
  - `Machine.sendTo` (for both `ChildMachine` descriptors and `ChildAddress` values)
  - `ChildOwner.sendTo`, `MachineRuntime.sendTo`, `ChildMachineRuntime.sendTo`, and `MachineStep.Children.sendTo`
  - `Logic.Endpoint.send` and `Logic.InitialContext.sendTo`
  - `MachineTarget.send` on `self`, `parent`, and `ClusterMachine.target`
  
  Transition commands (`enqueue.sendTo`) have no waiting caller and keep their existing behavior: a refused event fails the receiving machine on `LocalMachine` and refuses the sending step on `ClusterMachine`.
  
  Callers that previously handled only `StoppedError` on `sendTo` or `Logic.Endpoint.send` (for example in infallible finalizers or typed `Machine.logic` handlers) must now also handle or defect on `MachineSchemaDecodeError`:
  
  ```ts
  yield * Machine.sendTo(child, event).pipe(
    Effect.catchTag("StoppedError", () => Effect.void),
    Effect.catchTag("MachineSchemaDecodeError", (error) => Effect.logWarning(error))
  )
  ```
- 7f42114: `MachineTest.check` now explores the results of invoked work. A running timer elapses as one more branch with no option, so states behind timers are now visited and checked. An Effect's results are only a type, so you supply the values to try in `outcomes`. Each value is a separate branch. An unknown source name or a value of the wrong type does not compile:
  
  ```ts
  const report = yield * MachineTest.check(LoadMachine, {
    outcomes: { loadDocument: { done: ["# Title"], failure: [new LoadError()] } }
  })
  ```
  
  A result is tried only while its work runs, once per entry of the state that invoked it. Findings behind a result carry it in their replay, which `MachineTest.run` plans again. A scenario's `events` can now contain `MachineTest.WorkOutcome` results, and a trace lists the work that runs in `trace.work`. A supplied result that fails the machine, which only a machine with erased types allows, is reported as an `"outcome.failsMachine"` error. A name in `outcomes` that no state invokes as an Effect is reported as an `"outcomes.invalid"` error.
  
  The `"invocations"` limit is replaced by limits that say what was not explored: `"customOutcomes"`, `"effectsWithoutOutcomes"`, `"streams"`, `"logic"`, and `"children"`. A machine that invokes only timers can now get an `"exhaustive"` report. Step invariants now also run on result steps, so narrow `event` with `MachineTest.isWorkOutcome` before you read event fields. `transition.notCovered` now warns about an `onDone` or `onFailure` branch that the supplied values could have taken and did not.
- d3cfffd: Let work act on the child machines of its state on Cluster.
  
  `Machine.sendTo` and `Machine.stopChild` with the descriptor of a child machine now require a new capability, `Machine.ChildMachineRuntime`, instead of `Machine.MachineRuntime`. `LocalMachine`, `AtomMachine`, and `ClusterMachine` provide it, so a Cluster machine whose invoked work sends to the child of its state, or stops it, now compiles and runs.
  
  ```ts
  effects: {
    drive: Machine.sendTo(Counter, { _tag: "Add", by: 5 })
  }
  // Effect<void, StoppedError, Machine.ChildMachineRuntime>
  ```
  
  On Cluster, the work acts on the child that runs when it acts, through a persisted request saved outside the transaction of a step, and ignores a child that does not run, as a local host does.
  
  `Machine.spawn`, and `Machine.sendTo` and `Machine.stopChild` with a child address, still require `Machine.MachineRuntime`, which only a local host provides.
  
  Migration: a helper typed as requiring `Machine.MachineRuntime` that calls `Machine.sendTo` or `Machine.stopChild` with a child descriptor still compiles, but a type that expects the result of such a call to require exactly `Machine.MachineRuntime` now sees `Machine.ChildMachineRuntime`. `LocalMachine.RequiredServices` removes both.
- 0879f49: Run child machines on Cluster.
  
  `ClusterMachine.make` now accepts a machine whose states invoke a child machine. Each child runs as an entity of its own, of type `Type/childId`, which the layer of the parent registers with the same version. Each activation of the state starts a new child, `entityId/childId/revision`. The step that enters the state saves the start of the child with its input, and the step that exits it saves its stop, both in the transaction of the step's checkpoint, so a child runs exactly while its state is stored.
  
  ```ts
  const Counter = Machine.child("counter", counter)
  
  Hosting: {
    invoke: { src: "counter", input: ({ event }) => event.name, onDone: { target: "Ready" } },
    on: { Add: { stay: true, commands: ({ event }, enqueue) => enqueue.sendTo(Counter, event) } }
  }
  ```
  
  `enqueue.sendTo` with the descriptor of a child sends to the child that runs, and drops the event when none does. A child's `parent` is the target of its parent. A child that ends tells its parent, which applies its output as the end of the invocation. A child that fails fails its parent, also when the parent declares `onFailure`. A machine that fails or ends stops its children.
  
  A child is type checked as its own Cluster machine: a child that invokes a Stream or a `Logic`, or requires `Machine.MachineRuntime`, still makes its parent refused, and the error names what the child uses.
  
  New public types: `ClusterMachine.Checkpoint.Progress.Child`, `ClusterMachine.Checkpoint.Status.Stopped`, and the `"stopped"` status of a read snapshot. `join` of a stopped machine fails with `MachineFailedError`.
  
  Migration: machines now send to each other through a new `deliver` request instead of `send`. Nobody waits for its answer, so the target treats it as a local machine treats an event sent to it: an event that the target cannot apply, such as one whose transition throws, now fails the target, where before it was rejected and dropped. Code that matches on `Checkpoint.Status` or the read status must handle `Stopped` and `"stopped"`.
- 7011422: Give a Cluster parent the snapshots of its child machines.
  
  A state that invokes a child machine with `onSnapshot` now runs on Cluster instead of being rejected as `UnsupportedProcessLocal`. Each step of the child that plans its initial state or takes a transition, and leaves it active, saves its encoded snapshot as a persisted request to its parent in the transaction of its checkpoint. The parent applies it once, as a snapshot of the invocation, while it runs that child. A transition on a snapshot that cannot be applied fails the parent. A child whose parent declares no `onSnapshot` for it sends no snapshot.
- 61f50c9: `ClusterMachine.make` no longer compiles for a machine that Cluster cannot run: one whose states invoke a Stream, a `Logic`, or a child machine, or whose work requires `Machine.MachineRuntime`. These machines compiled before, and then rejected every request or failed while running. The error lists everything to replace:
  
  ```ts
  // "~effect/cluster/ClusterMachine/UnsupportedProcessLocal": {
  //   readonly invocations: "Stream" | "Child"
  //   readonly capabilities: "MachineRuntime"
  // }
  ClusterMachine.make("Sensor", machine, { version: "1" })
  ```
  
  When the compiler refuses a machine, replace the listed work with an Effect or a timer, or run the machine with `LocalMachine` or `AtomMachine`. A source that is registered and never invoked is accepted. Machines whose requirements are `any` are still checked at run time only.
  
  The requirements of a machine, `Machine.Machine.Services`, now say what its host must support. How a machine is written does not change, and neither does what `LocalMachine` and `AtomMachine` require.
  
  - The new `Machine.InvocationSupport<"Stream" | "Logic" | "Child">` is required once for each of these kinds that a state, or a child machine it invokes, invokes.
  - `Machine.MachineRuntime` is required only when the invoked work uses it, instead of by every machine that invokes work.
  
  Update a machine type that names `Machine.MachineRuntime` in its requirements to match. `LocalMachine.RequiredServices` removes all of these requirements, so use it instead of `Exclude<R, Machine.MachineRuntime>`.
- 06cbe55: Expose Cluster `Entity` tuning options, `shardGroup` routing, and a transactional `onCommit` hook on `ClusterMachine`.
  
  - `ClusterMachine.make` now accepts an optional `shardGroup?: (entityId: EntityId) => string` option, annotating both the entity and any invoked child entities with `ClusterSchema.ShardGroup`.
  - `ClusterMachine.toLayer` now accepts `LayerOptions<M, RE, RC>`, forwarding Effect Cluster's `Entity.toLayer` options (`maxIdleTime`, `concurrency`, `mailboxCapacity`, `mailboxMetrics`, `disableFatalDefects`, `defectRetryPolicy`, `spanAttributes`) to the entity and its children.
  - Added `LayerOptions.onCommit` and `CommitEvent<M>`, which run inside the same `MessageStorage` transaction immediately after each checkpoint commit (active, done, or failed) so SQL read-model projections and audit tables commit or roll back atomically with the checkpoint.
- 0cb797e: `ClusterMachine` runs the effects invoked by active states. An entity starts the work once the state that owns it is stored, applies the result as a step of its own, and is kept alive while work should run. After a crash, Cluster brings the entity up on another runner without a request, and the work of the stored state starts again.
  
  Work runs at least once and must be safe to repeat. Input mappers run again on recovery, with `Machine.InitialEvent`, and results are never stored: only the state they lead to is. Work that ends in a way the model does not handle fails the machine. The failure is stored with the last state, and later requests are rejected with the new reason `"MachineFailed"`. Streams, process logic, and child machines are still rejected.
  
  To migrate a `Storage` implementation, rename `load` to `loadForRequest`, add a `load(address)` that returns only the checkpoint, and deduplicate only requests in `commit`:
  
  ```ts
  const { origin, revision } = checkpoint
  if (origin._tag === "Request" && requestIds.has(origin.requestId)) return CommitResult.Duplicate()
  if (revision !== (stored?.revision ?? 0) + 1) return CommitResult.RevisionConflict()
  return CommitResult.Committed() // after storing the checkpoint, and the request id when there is one
  ```
  
  `Checkpoint.requestId` is now `Checkpoint.origin`, and `Checkpoint.status` is new. Give checkpoints stored before this change `origin: { _tag: "Request", requestId }` and `status: { _tag: "Active", invocations: {} }`. A checkpoint loaded without a status is rejected as `"InvalidCheckpoint"`.
- 0a4ba8b: The keep-alive request of a `ClusterMachine` is now held for as long as its work runs or its timers wait. It is not replaced periodically, so no crash can fall into the gap of a replacement.
  
  `ClusterMachine` needs `effect` 4.1.5 or later for this. Earlier versions answer the keep-alive request of a Cluster entity after about ten minutes, and a machine whose work runs longer would not come up again after a crash. The packages still accept every stable `effect` 4.x, so a project that uses `ClusterMachine` has to install 4.1.5 or later itself, together with matching `@effect/*` packages.
- 0dd0880: `ClusterMachine` keeps one live machine instance in memory per active entity. The checkpoint is loaded and decoded once, not for every request, and storage remains the truth: memory is loaded again after a failure, a passivation, or a conflict. A request redelivered to a live entity can run its resolvers again before storage recognizes it, so resolvers must stay free of effects.
  
  `ClusterMachine.Checkpoint` has a new `revision`, and `Storage.commit` must refuse a stale write with the new `CommitResult.RevisionConflict`. This stops an entity that lost its shard from overwriting a newer checkpoint. A conflicted request is applied once more to the stored state, and then rejected with the new reason `"RevisionConflict"`.
  
  To migrate a `Storage` implementation, persist `checkpoint.revision`, and let `commit` return `Duplicate` first, then `RevisionConflict` unless the revision is exactly one more than the stored one, where no stored checkpoint counts as `0`.
  
  Give checkpoints stored before this change revision `1`. A checkpoint loaded without a positive integer revision is rejected as `"InvalidCheckpoint"`. Stop instances of the previous version before migrating, because they neither assign nor check revisions.
- 8765c7b: Add `ClusterMachine.Client`, a client for one Cluster machine that takes what `send` of a local reference takes. Create it from the adapter, as `Entity.client` does:
  
  ```ts
  const client = (yield * adapter.client)("document-1")
  yield * client.send(Events.Rename({ name: "report" }))
  ```
  
  It accepts events built by the constructors of `Machine.events`, which the raw entity client refused. An event that its schema refuses is rejected as `"InvalidEvent"` before it is sent, and the machine goes on, instead of a defect in the caller. Rejections, including those of the machine, fail the effect with `ClusterMachine.Rejected`, now a yieldable error; Cluster failures such as a full mailbox are `ClusterMachine.ClientError`s.
  
  `ClusterMachine.RejectionReason` gains `"InvalidEvent"`.
- 5867725: Add `ClusterMachineProxy` to `@typeonce/effect-machine/cluster` to expose `ClusterMachine` adapters over any `effect/rpc` transport, including Web Workers, `SharedWorker`, Node worker threads, WebSockets, and HTTP.
  
  When a Cluster runner and its SQL database live in another thread or process — such as a browser Web Worker running `SingleRunner` with `SqlMachineStorage` — callers on the main thread have neither `Sharding` nor `ClusterMachine.Storage`. `ClusterMachineProxy` derives prefixed `send`, `snapshot`, and `changes` RPCs and gives callers a typed `ClusterMachineProxy.Client` with `send`, `snapshot`, `changes`, and `join`:
  
  ```ts
  import { ClusterMachineProxy } from "@typeonce/effect-machine/cluster"
  import { Effect, Layer } from "effect"
  import { RpcServer } from "effect/rpc"
  
  // Inside the worker or RPC server:
  const ServerLive = ClusterMachineProxy.toLayer(Order).pipe(
    Layer.provide(Order.toLayer()),
    Layer.provide(ClusterLive),
    Layer.provide(RpcServer.layerProtocolWorkerRunner)
  )
  
  // On the main thread or remote client (requires only RpcClient.Protocol and Scope):
  const program = Effect.gen(function*() {
    const client = (yield* ClusterMachineProxy.client(Order))("order-1")
    yield* client.send(Events.Pay({ amount: 50 }))
    const snapshot = yield* client.snapshot
  })
  ```
  
  Compose multiple Cluster machines onto one worker or server with `ClusterMachineProxy.toRpcGroup(A).merge(ClusterMachineProxy.toRpcGroup(B))` and `ClusterMachineProxy.layerHandlers`.
- 16005a7: `ClusterMachine` now runs on `Machine.toStep`, so a Cluster entity decides which work stops and starts, and whether a result still applies, exactly as the step does. Stored checkpoints keep their format.
  
  Three behaviours change on Cluster:
  
  - Work that uses `Machine.MachineRuntime` fails the machine with `ProcessLocalError`, instead of a missing service.
  - `children.sendTo` and `children.stop` in an input mapper reach the running child entity, as `Machine.sendTo` and `Machine.stopChild` already do. `children.spawn` is still refused.
  - A send to a child that the same step enters is dropped, as it is on `LocalMachine`.
  
  Each `Machine.MachineStep.Step` now lists the paths of the states it `exited` and `entered`, in order and each once, so a durable host can forget what it stored about exited states without building snapshots.
- 52bb1cd: Support `enqueue.stop(Child)` in synchronous transitions and per-entity startup input via `client.start(...input)` on `ClusterMachine` and `ClusterMachineProxy`.
  
  - `enqueue.stop(Child)` with a `ChildMachine` descriptor now stops the running child entity in the same transaction as the parent checkpoint, settles its invocation progress so it does not restart while its state remains active, and ignores a child that is not running. Passing a local `ChildAddress` still rejects as `UnsupportedProcessLocal`.
  - `ClusterMachine.Client` and `ClusterMachineProxy.Client` now expose `start(...input)` (and `ClusterMachineProxy.toRpcGroup` adds `${Type}.start`), allowing each entity instance to be initialized with its own schema-validated input or to commit its initial state before receiving an event.
  - `ClusterMachine.make` now accepts omitting the static default `input` for machines that declare `input`, requiring `client.start(input)` before sending events (or continuing to auto-start on `send` when a default input is supplied), and enforces that declared `input` schemas have JSON-compatible encoded representations.
- 587a086: `ClusterMachine` runs the timers invoked by active states. The step that enters a state stores when its timers are due, and the entity is kept alive until they fire. An entity that comes up again, on any runner, waits only for the time that remains, and fires a timer whose time has passed at once. `LocalMachine.resume` still starts the full duration again.
  
  The duration of a timer is evaluated after its step is planned and before the step is stored. A redelivered request can evaluate it again, so input mappers and timer sources must stay free of effects. An entity stays in memory while a timer waits, however long that is. Streams, process logic, and child machines are still rejected.
  
  A `Storage` implementation needs no change as long as it stores `Checkpoint` whole: due times are in `status.invocations`, and `origin` can be the new `{ _tag: "Timers" }`, which `commit` treats as any origin that is not a request. Checkpoints stored before this change need nothing beyond `status: { _tag: "Active", invocations: {} }`. A state that was stored before the machine declared one of its timers is given a due time when its entity comes up. A state stored with a timer the machine no longer declares is rejected as `"InvalidCheckpoint"`, so migrate it.
- 500fefd: Let Cluster machines send to each other.
  
  `ClusterMachine.make` returns an adapter with `target(entityId)`, a `ClusterMachine.Target` that names the entity of that machine by its type and id, as Cluster addresses it. On Cluster, `self` is the target of the machine's own entity.
  
  ```ts
  Pay: {
    target: "Paid",
    commands: ({ event, state }, enqueue) =>
      enqueue.sendTo(Ledger.target(state.ledger), { _tag: "Add", amount: event.amount })
  }
  ```
  
  An event that a step sends with `enqueue.sendTo` is saved as a persisted request to the target in the `MessageStorage` transaction of the step's checkpoint, so it is sent only when the step is stored, and the target applies it once. Work sends with `send` of a target, through the client of the target. The event is checked against the input events of the target at compile time.
  
  Migration: work that read `self.sessionId` or called `self.send` failed the machine before. It now reads the address of the entity, `Type/entityId`, and sends to the entity. A step that sends to a target that is not a `ClusterMachine.Target`, such as a child, and `enqueue.stop`, are still rejected as `UnsupportedProcessLocal`.
- 2f691d4: Store Cluster machines durably in SQL with `SqlMachineStorage`, from `@typeonce/effect-machine/cluster`.
  
  It provides `ClusterMachine.Storage` over the `SqlClient` that `SqlMessageStorage` uses. A step of a machine runs in the transaction of `MessageStorage`, and its commit joins it, so the checkpoint, the events the step emits, and the reply are stored together or not at all.
  
  ```ts
  import { SqlMachineStorage } from "@typeonce/effect-machine/cluster"
  import { Layer } from "effect"
  import { SqlMessageStorage } from "effect/cluster"
  
  const storage = Layer.mergeAll(SqlMessageStorage.layer, SqlMachineStorage.layer)
  ```
  
  `layer`, `layerWith`, and `make` run the migrations, which create `<prefix>_checkpoints` and `<prefix>_requests` (prefix `cluster_machine` by default). `layerMigrations` and `layerStorage` separate migrating from running. PostgreSQL and SQLite are supported.
  
  `ClusterMachine.checkStorage` checks that a `Storage` of your own keeps the contract machines rely on: fields stored unchanged, `Duplicate` before `RevisionConflict` before `Committed`, nothing written by a rejected commit, commits without a request never duplicates, entities kept apart, one winner between concurrent commits, and, given the `withTransaction` of `MessageStorage`, rollback with it. It fails with `ClusterMachine.StorageCheckFailure`, naming the scenario.
- 17fb064: A state that picks its work by a condition, such as `invoke: { src: ready ? "load" : "wait" }`, now carries the requirements of every source it can pick. Before, the choice resolved to nothing, so its services and the kinds of work that not every host runs were dropped from the machine's type.
  
  Some machines now require a service they were silently missing, and `ClusterMachine.make` now refuses at compile time a machine whose state can pick a Stream, logic, or a child machine by a condition, instead of failing when that work starts.
- 3bc5fa1: The machine model and its in-memory host are now separate modules. `Machine` declares, plans, and encodes a machine, and depends on no host. The new `LocalMachine` runs it in memory, next to `AtomMachine` and `ClusterMachine`. How a machine is written and how it runs do not change.
  
  Import `LocalMachine` from `@typeonce/effect-machine` and replace the moved names:
  
  ```ts
  // before
  const started = Machine.start(machine)
  // after
  const started = LocalMachine.start(machine)
  ```
  
  - `Machine.start`, `Machine.prepare`, and `Machine.resume` are `LocalMachine.start`, `LocalMachine.prepare`, and `LocalMachine.resume`.
  - `Machine.Prepared` and `Machine.Inspection` are `LocalMachine.Prepared` and `LocalMachine.Inspection`.
  - `Machine.ExecutionServices` is `LocalMachine.RequiredServices`.
  
  `Machine.MachineRef` now promises only what every host's reference provides. Processing an event in the sender's turn is documented as a guarantee of `LocalMachine.start`. The service behind `Machine.MachineRuntime` contains only `spawn`, `sendTo`, and `stopChild`, and child descriptors hold only an id and a machine.
- b7a8888: `send` of a `LocalMachine` reference now rejects an event that the schema of the machine refuses with `MachineSchemaDecodeError`, and the machine keeps running, as `Machine.toStep` and `ClusterMachine` already do. `MachineTarget.send` and `MachineRef.send` add `MachineSchemaDecodeError` to their error channel, and so do the `send` atoms of `AtomMachine` and a rejected `MachineTest` send. An event that a transition command (`enqueue.sendTo`) delivers is not checked at its send: a refused one still fails the machine that plans it.
  
  A timer that cannot start now has one failure mode: `Machine.MachineStep.Work.Timer.duration()` returns an `Exit`, which fails when the input mapper or the source throws and when the input names no duration. Every host settles the timer with that failure where it would have started.
  
  A transition that throws follows one documented rule on every host: the error goes to the sender when one waits for the event to be processed, and otherwise the machine fails. Each host keeps its behaviour.
  
  Every machine and every `Machine.logic` that `LocalMachine` runs now shares one process. A `send` to logic whose stop was already requested fails with `StoppedError`, as it does for a machine, and the `Initialized` inspection event of an inspected machine lists its entry paths and microsteps in the order of the reference planner.
  
  `Machine.MachineStep.Step` now splits work stopped when reaching a final state into `stop` (work of exited states, interrupted before publishing `snapshot`) and `stopAfter` (remaining work of non-exited states, interrupted after delivering `emitted`, latest first). Hosts carry out a step in order: `commands`, `stop`, `snapshot`, `emitted`, `start`, `stopAfter`. On non-final, failed, or owner-stopped steps, `stopAfter` is empty.
- 3f8a5bb: Let a Cluster machine leave memory while a long timer waits.
  
  A timer that waits longer than `DurableClock.InMemoryThreshold` (one minute by default, as for workflow sleeps) no longer keeps its entity alive. The step that stores its due time also saves, in the same `MessageStorage` transaction, a message to the entity that Cluster delivers at that time through `DeliverAt`. The entity may be passivated, and the message brings it back when the timer is due, on whichever runner owns it then. The path, id, and due time of the timer name the message, so the message of a wait that ended is ignored, and saving it twice is a duplicate. A timer that never ends saves no message and keeps nothing alive. A long wait stored by an earlier version gets its message the next time its entity comes up. Shorter timers stay in memory as before. The checkpoint format is unchanged.
  
  A long timer of an entity that left memory fires up to one `entityMessagePollInterval` after it is due.
- d47f8be: Add `Machine.toStep`, the pure form of a machine, for writing a host for a new runtime. Applications keep using `LocalMachine`, `AtomMachine`, or `ClusterMachine`.
  
  `Machine.toStep(machine, { self, parent, children })` returns synchronous functions that run nothing and call no user code. `start`, `send`, `settle`, `element`, `report`, `stop`, and `resume` each return the next state as an immutable value, together with the commands to carry out, the work to stop, the snapshot to publish, the emitted events, and the work to start, in that order. Work is an Effect, a timer, a Stream, a `Logic`, or a child machine, described as data that the host evaluates when it starts it. A result of work whose state was exited is ignored, so a host never compares generations, and a kept state can be stepped from again.
  
  ```ts
  const step = Machine.toStep(machine, { self })
  const loading = yield * step.send(started.state, Events.Load({ id: "a" }))
  const effect = work.effect() // the source runs here, at most once
  const loaded = step.settle(loading.state, work, Exit.isFailure(effect) ? effect : yield * Effect.exit(effect.value))
  ```
  
  A step plans with the same compiled planner as `LocalMachine`, so a host built on `Machine.toStep` takes events about as fast as `LocalMachine` plans them.
  
  `parent` is required for a machine that requires one, and `children` when its work acts on children. `resume` takes the progress of a durable host, so that work which ended does not run again. `Machine.MachineStep.Supported` lets a host refuse at compile time the kinds of work it does not run. `send` rejects an event that its schema refuses and keeps the machine.
- 4154f9e: Read a Cluster machine from outside its entity.
  
  A `ClusterMachine.Client` now has `snapshot`, `changes`, and `join`, as a local reference does. They read the machine from `ClusterMachine.Storage` and never ask the entity, so a read works from any process that reaches the store, whichever runner owns the entity, and whether or not it is in memory. Reading does not wake the entity or keep it alive.
  
  ```ts
  const program = Effect.gen(function*() {
    const client = (yield* adapter.client)("order-1")
    const snapshot = yield* client.snapshot // Option<ClusterMachine.Snapshot<M>>
    const output = yield* client.join.pipe(
      Effect.catchTag("MachineFailedError", (failed) => Effect.die(failed.failure))
    )
  })
  ```
  
  `ClusterMachine.Snapshot` is `active`, `done` with the output, or `failed` with the text of the failure, each with its revision. The view is narrower than a local `MachineRef`: reads see committed checkpoints only, `changes` reads again after each `readInterval` (a new option of `ClusterMachine.make`, one second by default) and may skip checkpoints committed between two reads, a failure is text rather than a `Cause`, and there is no `stopped` status.
  
  Reads require `ClusterMachine.Storage`. A checkpoint of another definition or version, or one the machine cannot hold, fails the read with `ClusterMachine.ReadError`.
- 1f967e4: The types of `LocalMachine`, `AtomMachine`, and `ClusterMachine` now say only what can happen. Transitions, actions, and initial states are synchronous, so the types that described effects inside them are removed. Runtime behavior does not change.
  
  Most were always `never`, so delete the mention:
  
  - `Machine.ActionError`, `Machine.ActionServices`, and `Machine.ActionRequirement`. Replace `Machine.PlanningServices<R>` with `R`.
  - `Machine.Machine.InitialError` and `Machine.Machine.InitialServices`, with the `InitialE` and `InitialR` type parameters of `Machine.Machine`, `Machine.Definition`, `Machine.make`, and every API generic over a machine. Delete the seventh and eighth type arguments of a written-out `Machine.Machine<...>`, and the fourth and fifth of `Machine.Definition<...>`.
  - The `E` and `R` type parameters of `Machine.Machine.HandlerContext`, `HandlerResult`, `InitialResult`, and `StateActionResult`, and the `Requirements` type parameter of `MachineTest.Microstep`. Delete these arguments. A `HandlerContext` that still passes `never, never` compiles with another meaning.
  
  The others described values that no API produces or accepts:
  
  - `Machine.Runtime` and `Machine.Runtime.Requirement`. Handlers raise and emit events with `Machine.Commands`.
  - `Machine.Machine.AnyStateConfig`, `StateConfig`, `ChoiceStateConfig`, and `EventHandlerMap`. Use `Machine.Machine.StateHandler`.
  - `Machine.Machine.InvokeOwned` and `InvokeSource`. Use `Machine.Machine.Invocation`.
  - `Machine.Machine.EventTransitionReturn`, `EventHandlerReturn`, `AlwaysReturn`, `DoneReturn`, `ChoiceReturn`, and `InvokeOutcomeReturn`. They have no replacement.
  
  `LocalMachine.RequiredServices<R>`, which replaces `Machine.ExecutionServices<R>`, only removes the requirements that a local machine provides. The errors of a machine whose requirements are `any` are listed exactly instead of as `unknown`.
- 937a477: Names that mean something else in Effect Workflow or Effect Cluster are renamed. Behavior does not change, but stored Cluster checkpoints need a migration.
  
  An `Activity` of Effect Workflow runs once and its result is recorded. The work a state invokes is not recorded, so it is now called an invocation everywhere:
  
  | Before                                                            | After                                                |
  | ----------------------------------------------------------------- | ---------------------------------------------------- |
  | `Machine.activityDefinitions`                                     | `Machine.invocationDefinitions`                      |
  | `Machine.Machine.ActivityDefinition`                              | `Machine.Machine.InvocationDefinition`               |
  | `Inspection.Activity`                                             | `Inspection.ProgramInvocation`                       |
  | `Inspection.ActivityStarted` and its `_tag`                       | `Inspection.ProgramInvocationStarted`                |
  | `Inspection.ActivityStopped` and its `_tag`                       | `Inspection.ProgramInvocationStopped`                |
  | `activity` of both records                                        | `invocation`                                         |
  | `Inspection.Causation`: `{ _tag: "Activity", activitySessionId }` | `{ _tag: "ProgramInvocation", invocationSessionId }` |
  | `MachineDocument.Activity`                                        | `MachineDocument.Invocation`                         |
  | `MachineDocument.State`: `activityIds`                            | `invocationIds`                                      |
  | `MachineDocument.MachineDocument`: `activities`                   | `invocations`                                        |
  | Ids `"<state>:activity:<n>"` in a machine document                | `"<state>:invocation:<n>"`                           |
  
  `MachineDocument.schemaVersion` is now `4`. Export saved documents and static sites again.
  
  A `MachineId` of Effect Cluster names the runner that generates an id. A checkpoint stores the id of a machine definition, and now says so:
  
  | Before                                                  | After                    |
  | ------------------------------------------------------- | ------------------------ |
  | `ClusterMachine.Checkpoint`: `machineId`                | `definitionId`           |
  | `ClusterMachine.RejectionReason`: `"MachineIdMismatch"` | `"DefinitionIdMismatch"` |
  | Log annotation `machineId` of `ClusterMachine`          | `definitionId`           |
  
  Stop the instances of the previous version, then rename `machineId` to `definitionId` in every stored checkpoint and keep its value. A checkpoint that still has `machineId` is rejected as `"DefinitionIdMismatch"`. Deploy clients together with runners: neither version decodes a `Rejected` reply, stored or sent, that has the other version's reason.
  
  `Logic.Scope` sat next to Effect's `Scope` in the same signatures and meant something else. The capabilities given to `Logic` are renamed:
  
  | Before          | After                  |
  | --------------- | ---------------------- |
  | `Logic.Scope`   | `Logic.InitialContext` |
  | `Logic.Context` | `Logic.RunContext`     |
  | `Logic.Address` | `Logic.Endpoint`       |
  
  `ChildAddress` keeps its name: it is the typed id a parent uses to reach a child, which is what an address is in Effect Cluster. `Logic.Endpoint` is the object that sends to and stops a process.
- ed66256: Each run of invoked work now owns its own `Scope` on `LocalMachine` and `AtomMachine`, as it already did on `ClusterMachine`. The scope closes when the work ends or its state is left, so resources acquired with `Effect.acquireRelease` or `Effect.addFinalizer` are released with the run instead of piling up until the machine stops.
  
  An Effect and a Stream get a new scope for every run. Logic gets one from its `initial` through the end of its `run`. A timer acquires nothing, and a child machine's own work follows the same rule.
- 1935ee9: Add `Machine.InvocationEvent`, the lifecycle event of a step caused by invoked work. When the output, typed failure, stream element, or child snapshot of an invocation leads to a transition, the `entry`, `exit`, `always`, and input-mapper callbacks of that step receive it as their `event`. It names the invoking state and invocation and what was reported:
  
  ```ts
  entry: ;
  ;(({ event }) => {
    if (Machine.isInvocationEvent(event)) {
      event.path // "Loading"
      event.id // "load"
      event.kind // "Done" | "Failure" | "Element" | "Snapshot"
    }
  })
  ```
  
  `Machine.Machine.LifecycleEvent` now includes `Machine.InvocationEvent`, so code that treated every event other than `InitialEvent` as a declared event must also handle it. Before, such callbacks received an undocumented internal object. A machine restarted by `ClusterMachine` passes `InitialEvent` to the input mapper of restarted work.

### Patch Changes

- b62ceaa: Name the compile errors of `ClusterMachine.make` under the module's path, as its other identifiers are: `~effect/cluster/ClusterMachine/UnsupportedProcessLocal` and `~effect/cluster/ClusterMachine/NonJsonEncoded`, instead of `~effect/ClusterMachine/...`.
- 68ade7e: Document the Cluster host: when to choose it, what runs and how often, the failed status, timers, children, what is refused and why, the client, and the Storage contract with its SQL implementation.
- a60b960: Separate deciding which invoked work a state starts from running it. This internal change does not affect the public API or runtime behavior.
- 65d7834: Document why `ClusterMachine` refuses Streams and `Logic`: their progress lives only in memory, so work that Cluster runs again after a crash or a move would apply elements twice or lose a process's state. The docs of `Machine.InvocationSupport` now say that Cluster runs child machines, and the modeling guide names `Machine.ChildMachineRuntime`.
- bc46912: Keep a Cluster machine alive on hosts that provide an `Entity.KeepAliveHandler`. A machine whose work runs or whose timer waits now calls `Entity.keepAlive` whenever the host supports it through a handler or through the latch of a `Sharding` runner, instead of only through the latch. Before, such a host logged that it could not keep the machine alive, and its work was not recovered after a crash.
- ec20412: `MachineTest.run`, `MachineTest.explore`, and `MachineTest.check` now follow which work runs with the same rules as every host. Work invoked as `Logic` or as a child machine ends when a transition stops it with `enqueue.stop`, so `trace.work` no longer lists it, and `MachineTest.check` tells the state after the stop apart from the state before it.
  
  A `Machine.toStep` step whose planning fails the machine now names the event it planned in `event`. A result of work that fails the machine without a transition still plans no event, so a host can tell the two apart.

## 0.47.1

### Patch Changes

- e94e508: Fix `invoke` arrays rejecting `resolve` as an excess property when an entry's outcome declares `branches` and `resolve`.
  
  Each entry in an `invoke: [...]` array now accepts the same outcome shapes as a single `invoke: { ... }` object, and unknown targets in any entry are still reported.

## 0.47.0

### Minor Changes

- 67f11cc: Compile errors for common machine mistakes now name the fix instead of reporting `never`:
  
  ```ts
  Pay: { target: "Archivd" }
  // Unknown target "Archivd". Declared: Editing, Checkout, Archived
  
  invoke: { src: "loadd", onDone: { stay: true } }
  // Unknown source. Registered: load
  ```
  
  `Machine.handle` reports a misspelled target, source, or owner, a missing `data`, the root or a history state used as a target, and an `on`, `always`, `onDone`, or `invoke` on a final or choice state.
  
  A transition that targets a state below an inactive valued state, such as `{ target: "Checkout.Paid" }` from outside `Checkout`, used to fail while planning. It is now a compile error: target `"Checkout"` with a `branches` entry and construct the child with `select.target("Checkout", { data, states: { Paid: {} } })`.
- 573636b: Ship agent documentation as `AGENTS.md`, `CLAUDE.md`, and `ai-docs/` in the package, replacing `docs/`.
  
  An agent working in a project can now read documentation matching the installed version from `node_modules/@typeonce/effect-machine/AGENTS.md`. Replace links to `docs/agent-guide.md`, `docs/root-api.md`, `docs/effect-atom-react.md`, and `docs/machine-review.md` with that file, or with the matching section under `ai-docs/src`.
- 8f60a45: Export the `Machine.MachineRuntime` type, the service required by `Machine.sendTo`, `Machine.stopChild`, and `Machine.spawn`. Exported helpers built from these operations now emit declarations with `declaration: true`, whether their type is inferred or annotated:
  
  ```ts
  export const stop = <Event>(
    child: Machine.ChildAddress<Event>
  ): Effect.Effect<void, never, Machine.MachineRuntime> => Machine.stopChild(child)
  ```
  
  Only the type is public; the service is still provided by the running machine. `MachineTest` also exports `CausalRuntimeCommandAttempt` and `FiniteChoiceState`, the types of `CausalRuntimeCommandFailure.attempted` and the choice member of `FiniteState`, so values that use them can be named too.
- 5202573: Exported machines now get compact declarations. `.handle` returns `Machine.Machine<…>` directly, so a library's emitted `.d.ts` names a machine by its schemas and outcomes instead of printing the whole handler config with every handler's context. The machine's type is unchanged. Declarations of `Machine.child` and `Machine.childFamily` descriptors built from a handled machine shrink the same way.
  
  `Machine.Machine.HandleTreeResult` is removed. Regenerate declarations that name it; the regenerated declarations name `Machine.Machine<…>` instead.
- d1d9137: Add `MachineTest.check`, `MachineTest.analyze`, and the `effect-machine check` command, so a machine can be verified with one call and no browser.
  
  `check` reports states with no path from the initial state, public events with no handler, nondeterministic planning, planner law violations, invariant failures, and declared branches that were never taken. It derives input and events from the machine's schemas, and each finding from a run includes the events that reproduce it. A report is `"exhaustive"` only when nothing limited exploration; otherwise `limits` says why it is `"bounded"`.
  
  ```ts
  const program = Effect.gen(function*() {
    const report = yield* MachineTest.check(Checkout)
    return report.ok // false when any finding is an error
  })
  ```
  
  From a shell, `effect-machine check src/checkout.ts --json` prints one JSON object and exits with status 1 on any error.
- 8fe38a0: The `Machine.Machine` namespace now exposes only its public API. The internal helper types that implement `.handle` and its compile-time checks, such as `Machine.Machine.HandlerTreeEvidence`, `Machine.Machine.NormalizeObjectConfig`, and `Machine.Machine.ValidateObjectConfig`, are no longer reachable from outside the package, and the API reference no longer lists them.
  
  Code that named one of these helpers should name the public type it was used to compute, such as `Machine.Machine.States`, `Machine.Machine.Snapshot`, or `Machine.Machine.StateHandler`. `Machine.Machine.HistoryDefaultEntry`, `Machine.Machine.ChoiceStateConfig`, `Machine.Machine.InvokeOwned`, and `Machine.Machine.EventConstructorInput` stay public and are now documented, because handler configurations and event constructors are declared with them. Declarations emitted for exported machines, child descriptors, atoms, event constructors, and handler helpers are unchanged.
- 284608e: `MachineTest` now has one name for each enqueue-oriented runtime API. The deprecated `runRuntimeCommands` and `formatRuntimeTranscript` are removed: use `runEnqueuedCommands` and `formatEnqueuedTranscript`. The duplicate type names `RuntimeModelStep`, `RuntimeModelOptions`, `RuntimeInspectionContext`, `RuntimeAssertionContext`, `RuntimeCommandActual`, `RuntimeCommandRecord`, and `RuntimeTranscript` are removed: use the same types under their `Enqueued` names, such as `EnqueuedRuntimeModelOptions` and `EnqueuedRuntimeTranscript`.
  
  Child states can now be named `initial` or `with`. Both names were reserved for target builders that no longer exist. `Machine.initialDefinition(machine).selection.kind` is now typed as `"initial"`, the only value it returns.
  
  Unused types that no API accepts or returns are removed: `Machine.Machine.ChoiceResult`, `InitialReturn`, `TargetSelection`, `HandlerEffect`, `HandlerError`, `HandlerServices`, `InvokeEmits`, `FinalOutputReturn`, `InvokeTransition`, and `StateConfigs`, `Machine.Runtime.Protocol`, `Machine.Runtime.Events`, and `Machine.Runtime.Emits`, and `Machine.SpawnIdOptions`. Use `Machine.SpawnOptions` with an `id` in place of `SpawnIdOptions`, and `Effect.Error` or `Effect.Services` in place of the handler extractors.
- 17151f2: Remove the target builder types `Machine.Machine.TargetBuilder`, `LocalTargetBuilder`, `BranchTargetBuilder`, `FullTargetBuilder`, and `HistoryTargetBuilder`. No API accepts or returns them since transitions became declarations: name a destination with `target`, `update`, `history`, `initialize`, or `stay` instead, and type a snapshot with `Machine.Machine.SnapshotByIdentifier`.
  
  In the devtools, `MachineWalkthrough.Choice` no longer has a `title` field. It always held the same value as `branchKey`, the `branches` entry as written, such as `target:Paid`. Read `branchKey` instead.
  
  The API reference now describes the current API, including `Machine.make`, `Machine.logic`, `Machine.eventsFromSchemas`, and the transition inspection types.
- bed3603: Exported values whose types expand public Effect Machine types now emit declarations with `declaration: true`. Interfaces such as `Machine.Machine`, `Machine.ChildMachine`, the target and transition results, and event constructions were keyed by private symbols, so a declaration that printed their members, for example through a mapped type, failed with TS4023. Their type-level keys are now string literals in the same form as `Machine.TypeId`, such as `"~effect/Machine/NoTarget"`. These keys exist only in the types; runtime values are unchanged.
  
  `Machine.StateDeclaration` names the declaration accepted by `Machine.state`, so a helper can use it as a constraint. `AtomMachine.select` and `AtomMachine.can` can now be re-exported from a module that emits declarations.
- 42e2d90: Declare conditional transitions inline, with `branches` next to `resolve`, so one transition can be read and edited alone. The compiler checks one against the other in both directions, and rejects a resolver that does not return a `select` call on every path:
  
  ```ts
  Pay: {
    branches: [{ target: "Charging" }, { update: "root" }, { stay: true }, { decline: true }],
    resolve: ({ event, select }) => {
      if (event.amount < 0) return select.decline()
      if (event.amount === 0) return select.stay()
      return event.preview
        ? select.update({ root: { total: event.amount } })
        : select.target("Charging", { data: { amount: event.amount } })
    }
  }
  ```
  
  To migrate: move each `make({ branches })` group into its transition and drop its keys and `title`, so `select.key(...)` becomes `select.target(path, ...)`, `select.update({ owner: value })`, `select.history(path)`, `select.initialize({ input })`, or `select.stay()`. Two keys that reached the same destination are now one entry. Remove `declinable: true`, list `{ decline: true }`, and replace the `decline()` context function with `select.decline()`.
  
  `none` is replaced: `{ none: true }` becomes `{ stay: true }`, `{ none: true, reenter: true }` becomes `{ reenter: true }`, and `{ none: true, resolve }` becomes `{ stay: true, commands }`. Every plain transition accepts `commands: (context, enqueue) => ...`.
  
  `update` is now a record with one owner, so `data` only ever means the target's value: `{ update: "root", data }` becomes `{ update: { root: data } }`, and `{ target, update: "Owner", data: () => ({ target, update }) }` becomes `{ target, data, update: { Owner: value } }`. Inside a `branches` list, an entry still names its owner as a string, `{ target, update: "Owner" }`, and the value goes in its `select` call.
  
  `guard` and `decline` now exist only on `on` handlers and `always`. On `onDone`, `onFailure`, `onElement`, `onSnapshot`, and `choice`, which have no other candidate, use `{ stay: true }` or select a destination. A retained transition's `branchKey` and a transition definition's `key` are now the entry as written, such as `target:Paid`, and `title` is removed.
  
  In the Oxlint plugin, `no-conditional-none-branch` becomes `no-conditional-stay-branch`, and `no-redundant-resolve` is removed because the compiler now rejects what it reported. Resolvers for invocation outcomes and `always` may select `stay` conditionally, because `Machine.can` queries only events.

### Patch Changes

- b24c367: The npm page for `@typeonce/effect-machine` now links to the API reference at https://effect-machine.typeonce.dev.
- ca51c52: Every API example in the published source now has a title, and the core package's examples compile and run against the current API.
- fda7c8c: Fix invocation results that were already queued when their state exited. Such a result no longer runs `onDone`, `onFailure`, `onElement`, or `onSnapshot` for the invocation started when the state is entered again, whether through `reenter: true`, an ancestor's reentry, or a separate exit and entry.
  
  This applies to Effect, Stream, timer, `Logic`, and child machine invocations. A result produced while its state stays active is still delivered, even after a finished child has been removed.
- 104f98a: Internal: check the compiled execution plan's transition contexts, targets, and commands at compile time instead of through `any` casts. Machine behavior and the public API are unchanged.
- 7ffcab7: Internal: check planner target resolution, invocation sources, and runtime child operations at compile time instead of through `any` casts. Machine behavior and the public API are unchanged.

## 0.46.0

### Minor Changes

- 3310fec: Start work invoked by an entered state in the sender's turn. When `MachineRef.send` processes an event on an idle machine, each invocation the event enters runs until it first suspends before `send` returns. A browser call that requires user activation, such as `window.open` or `navigator.clipboard.writeText`, now works in the first step of an invoked Effect when the event is sent from a click handler.

  An invocation's outcome is still handled in a later turn, even when the work completes without suspending, so the entered state is always observed before `onDone` or `onFailure` leaves it. Synchronous work before the first suspension now runs on the sender; keep expensive computation behind a suspension.

## 0.45.1

### Patch Changes

- 6739e91: Fix a machine that hung when a child's invocation `onDone` sent an event to its parent and the parent's transition stopped that child.

  The parent now leaves the state and stops the child, and the child's scope closes normally.

## 0.45.0

### Minor Changes

- 10b1458: Process an event sent to an idle local machine in the sender's turn. When `MachineRef.send` returns, work that completes without suspending, including raised events and the committed state, is reflected by `snapshot`. Suspending work, such as a started invocation, continues in the background, and events sent while the machine is processing are queued behind it. `changes` subscribers still receive every snapshot in order once the sender yields. `MachineTarget.send` keeps promising only delivery.

  `AtomMachine` snapshot and selector atoms now update before the event handler that wrote to `send` returns. Controlled inputs bound to machine state keep their value, and form validation reads the current input.

  Stopping an idle machine now completes an observed `emissions` stream.

## 0.44.0

## 0.43.0

### Minor Changes

- c9934ae: `MachineState` now renders child machines: pass a child bridge such as `machine.child(QuantityChild)` and the path and snapshot are typed by the child machine. `inactive` also renders while the state that owns the child is not active. `MachineStateProps` now takes the bridge type and the path, `MachineStateProps<A, Path>`.

  Add `useMachineResult(atom)` for custom readers of result atoms such as `AtomMachine.select`, `matches`, or `can`. It serves the planned value during server rendering and hydration and keeps the last success while the machine starts, so hydrated markup is not replaced. Add `AtomMachine.isMachineAtom` to tell machine bridges from child bridges.

  `createMachineContext` factories can declare a per-owner capability layer as a second parameter, and the Provider then requires a matching `layer` prop:

  ```tsx
  const SignIn = createMachineContext((input: SignInInput, navigation: Layer.Layer<Navigation>) =>
    AtomMachine.bind(Atom.runtime(Layer.provideMerge(navigation, AppLayer))).make(SignInMachine, input)
  )

  <SignIn.Provider input={input} layer={navigationLayer(router)} />
  ```

### Patch Changes

- 1d6c808: Serve referentially stable server values from machine atoms, so React no longer warns that `getServerSnapshot` should be cached while hydrating `MachineState` or other hooks that read machine atoms.

## 0.42.0

### Minor Changes

- 4e9d412: Deliver `send` and `stop` writes made while an atom machine is still starting. Writes to `MachineAtom.send`, `MachineAtom.stop`, `ChildMachineAtom.send` and `ChildMachineAtom.stop` before readiness are now held and delivered in write order once the machine is ready, instead of being dropped. The write result stays waiting until delivery and fails with the startup error if startup fails. Writes after the machine stopped still fail with `StoppedError`, and child writes still fail with `ChildNotActiveError` when the owning state is inactive.

  `NotReadyError` is removed from `AtomMachine` and from the `send` and `stop` failure types. Remove any handling of it.

  Add `AtomMachine.MachineAtom.Any` and `AtomMachine.ChildMachineAtom.Any` for code that accepts any bridge, including bridges for machines without events, and the `MachineAtom.State`, `MachineAtom.Event` and `ChildMachineAtom.State` extractors:

  ```ts
  type Bridge = AtomMachine.MachineAtom.Any;
  type State = AtomMachine.MachineAtom.State<typeof CounterMachineAtom>;
  type Event = AtomMachine.MachineAtom.Event<typeof CounterMachineAtom>;
  ```

- 36b1c0a: `ChildAlreadyExistsError` now appears in a machine's error type only for invocations whose child id you choose: logic invocations with an `address` and `Machine.child` invocations. Effect, Stream, and timer invocations run under runtime-owned ids and cannot collide, so a machine that only invokes them no longer carries `ChildAlreadyExistsError` in `Machine.Error`. Invocation ids within one state must be distinct; a repeated source without distinct `id`s or a reused `id` is now a type error and is rejected when the machine is constructed.

  A parent that invokes a fixed child through `children` now needs `onFailure` exactly when the child's own error type is reachable. Remove `onFailure: { none: true }` handlers that only swallowed `ChildAlreadyExistsError`; they are now rejected as unreachable, like an unreachable `onDone`.

  Constraint failures now explain themselves instead of reporting `never`. Starting, resuming, preparing, or planning a machine with a required parent reports `Machine declares a required parent and cannot run as a root`, and an unreachable `onDone`, `onFailure`, `onElement`, or `onSnapshot` names the channel and source, for example `Invocation 'forever' never completes, so onDone is unreachable`.

- 71d41b9: Bind started machines to the caller's `Scope`.

  `Machine.start`, `Machine.resume`, and `prepared.start` now require `Scope.Scope`, like `Effect.forkScoped`. Closing that scope is equivalent to `ref.stop`: active invocations are interrupted, owned children stop, the snapshot becomes `stopped`, and later sends fail with `StoppedError`. A machine that stops or completes earlier releases its place in the scope, so long-lived scopes do not accumulate finalizers. For `prepared.start`, the scope that first evaluates it owns the machine. `AtomMachine` is unaffected.

  Wrap programs that start machines in `Effect.scoped`, or own a scope explicitly when a machine must outlive the caller:

  ```ts
  const program = Effect.scoped(
    Effect.gen(function* () {
      const ref = yield* Machine.start(machine);
      yield* ref.send(Events.Go());
    })
  );

  const detached = Effect.gen(function* () {
    const scope = yield* Scope.make();
    return yield* Machine.start(machine).pipe(Scope.provide(scope));
  });
  ```

- 5eda754: Reading an `AtomMachine` bridge on the server no longer starts the machine. Every bridge atom now has an Effect Atom server value, so `Atom.getServerValue` and the server render of `@effect/atom-react` hooks return the machine's planned startup state without running startup commands, invocations, or services.

  `result` serves `Success(state)` and `snapshot` serves `Success({ status: "active", state })`, both waiting, where `state` is the state `Machine.planInitial` settles into with the bridge's input. `select`, `selectSnapshot`, `matches`, `can`, and `family` projections serve the same projection of that state. `child(Child)` serves the planned child state when the planned parent state invokes `Child`, and `Option.none()` otherwise. `ref`, `send`, and `stop` serve `Initial`, as does every atom of a bridge whose startup state cannot be planned synchronously. Resumed bridges serve their resumed snapshot.

- edebb70: A transition that combines `target` and `update` can now enter a choice state. The owner is updated first, so the choice resolver reads the new value through `containingState`, `ancestors`, or `root` before the chosen branch is entered. With a choice target, `data` constructs only the owner value:

  ```ts
  Idle: {
    on: { Bump: { target: "Route", update: "root", data: ({ root }) => ({ count: root.count + 1 }) } }
  }
  ```

  A declared branch group can declare the same pair and select it with `select.route({ update: { data } })`. Every branch the choice can reach, including through nested choices, must stay below the updated owner: an escaping branch is a type error such as `Choice 'Route' branch 'out' targets 'Outside' outside the updated owner 'Flow'`, and `handle` rejects it at construction.

## 0.41.1

### Patch Changes

- 456c8b8: Accept Effect `^4.0.0` again. Effect 4.0.5 is not required: the `effect`, `@effect/atom-react`, and `@effect/platform-*` requirements return to `^4.0.0`, so projects on any stable Effect 4 release can install this version without upgrading Effect.

## 0.41.0

### Minor Changes

- c0d60f0: Require Effect 4.0.5 or newer. The `effect`, `@effect/atom-react`, and `@effect/platform-*` requirements now accept `^4.0.5`, which includes Effect's fix for repeated rebuilds of derived atoms.

  Upgrade `effect` and any installed `@effect/*` packages to matching 4.0.5 or newer versions.

## 0.40.0

### Minor Changes

- 2d10472: Require stable Effect 4 across the core library, React integration, and devtools. Effect and `@effect/atom-react` peer requirements, and devtools platform dependencies, accept `^4.0.0`.

  Upgrade `effect` and any installed `@effect/*` packages from release candidates to matching stable 4.0 versions. React users must also upgrade `@effect/atom-react` to 4.0.0.

  Use Effect's new import paths in application code: `effect/reactivity`, `effect/cluster`, `effect/rpc`, and `effect/Arbitrary` replace their `effect/unstable/...` paths.

## 0.39.0

### Minor Changes

- e20e054: Replace `Machine.targets(Root)` references with declared state paths. Transitions, initial edges, history, owner updates, and named branches now take dotted path strings, spelled the same way as snapshot paths. They are checked against the root passed to `make` and suggested by the editor. The root node is `"root"`, so a top-level state can no longer use that name.

  Restart the machine from fresh input with `initialize`, which replaces root targets. Machines without input use `initialize: true`, and branch declarations use `{ initialize: true }` with `select.branch({ input })`.

  ```ts
  Machine.make({ root: Root, input: Input, events: Events }).handle({
    initial: { target: "Idle" },
    on: {
      Increment: {
        update: "root",
        data: ({ root }) => ({ ...root, count: root.count + 1 }),
      },
      Reset: { initialize: ({ event }) => ({ id: event.id }), reenter: true },
    },
    states: { Idle: { on: { Resume: { history: "Checkout.recent" } } } },
  });
  ```

  To migrate, remove `Machine.targets`. Replace `targets.root.A.B` with `"A.B"`, `update: targets.root` with `update: "root"`, and `{ target: targets.root, input }` with `{ initialize: input }`. Rename any top-level state named `root`. Declarations stored in variables before they reach `make` or `.handle` need `as const`.

### Patch Changes

- 86968b6: Check the public `Machine` operations against their implementations at compile time.

  `Machine.start`, `resume`, `plan`, `planInitial`, `can`, `enabled`, `isFinal`, `encodeSnapshot`, `decodeSnapshot`, `make`, and the event protocol builders no longer rely on unchecked casts, so their documented signatures now stay in sync with runtime behavior. Planning failures are classified consistently across runtime strategies: non-stabilization and schema failures stay typed, startup throws become `StartupError`, and other handler throws remain defects.

## 0.38.1

### Patch Changes

- a3f54ab: Upgrade Effect and companion packages to `4.0.0-rc.117`. Install matching Effect packages when upgrading.

## 0.38.0

### Minor Changes

- 36dde0f: Upgrade Effect and companion packages to `4.0.0-rc.116`. Install matching Effect packages when upgrading.

  `MachineTest.scenarios`, `finiteModels`, and `runtimeCommands` now produce native `Arbitrary` values from `effect/unstable/arbitrary/Arbitrary`. Custom input, event, and command generators must use that module instead of FastCheck. Use `Arbitrary.schema(schema)` for schema-derived generators, `Arbitrary.array` for sequences, and `Arbitrary.sampleEffect` or `Arbitrary.checkEffect` to sample and check them. In `@effect/vitest`, replace `fastCheck: { numRuns }` with `arbitrary: { runs }`. Generate new replay tokens; earlier FastCheck seeds and paths do not reproduce the same cases.

  Command sequences shrink by removing irrelevant commands while retaining the remaining values. Fix finite-model verification of exit and entry paths when an ancestor's initial choice resolves inside an active compound state.

## 0.37.0

### Minor Changes

- 794a12a: Add `Machine.waitFor(ref, predicate)` for external Effects and tests awaiting a current or subsequent published snapshot. Type predicates narrow the result. Unmatched failures preserve their Cause, stopping fails with `StoppedError`, and completion without a match fails with `Cause.NoSuchElementError`. Compose `Effect.timeout` to bound the wait; cancellation releases observation without stopping the machine.

  Effect, Stream, and timer invocations now run inside `Machine.invoke` spans with machine, state, source, and invocation identity. Use ordinary Effect tracing configuration to export them. This preserves resource ownership and does not propagate each sender's trace context through the mailbox.

  Fix indexed self-transitions and reentry for states without a value schema, so their invocations restart consistently with the generic runtime.

## 0.36.0

### Minor Changes

- 21fbf58: Pass machine input directly to root initial constructors, including parallel regions, without retaining startup-only values in root data. A root transition uses `{ target: targets.root, input }` to reconstruct root and its initial children with fresh input; `reenter: true` restarts the root lifecycle when the handler is at root. Root updates continue to use `{ update: targets.root, data }` and retain active children.

  Use `target` instead of `initial` on event transitions. Named branch selectors now accept one construction object: `select.checkout({ data: cart, states: { Review: { data: review } } })`. Replace `.from(value)` with `({ data: value })`, `.decoded(value)` with `({ decoded: true, data: value })`, and chained owner updates with `update: { data: owner }` inside the same call. History fallbacks use `target({ states: ... })` with a complete tree containing their owner.

  Input remains limited to root construction and the root's initial callbacks. Nested initializers use state data and ancestors. Explicit subtree construction preserves source-local parallel retention, schema validation, and declared branch inspection.

## 0.35.0

### Minor Changes

- e72b7f5: Declare initial edges and data together in `.handle`. Remove `initial` from `Machine.state`, remove `initial` and `initialConfiguration` from `Machine.make`, and move shared startup data into the root handler's `root` value or input callback. Each compound declares `initial: { target, data? }`; parallel handlers use an `initial` map of region data. Initial targets must be direct children and remain inspectable without executing constructors.

  ```ts
  const root = Machine.state({ states: { Locked: {}, Unlocked: {} } });
  const targets = Machine.targets(root);
  const machine = Machine.make({
    root,
    events: Machine.events({ Coin: {} }),
  }).handle({
    initial: { target: targets.root.Locked },
    states: { Locked: { on: { Coin: { target: targets.root.Unlocked } } } },
  });
  ```

  Replace declarative `from` callbacks with `data`, which accepts literals or callbacks. Supply already-decoded values with `{ decoded: true, data: valueOrCallback }`. For root or region data that itself contains `decoded: true` and `data` fields, use a callback returning the ordinary schema input. Bound branch and history builders retain `.from` and `.decoded`. Replace command-producing `initialize` callbacks with `entry`/`exit` handlers or invocations; definitions become executable only after `.handle` captures their initial declarations.

## 0.34.0

### Minor Changes

- c1b0693: Declare transitions as objects using references from `Machine.targets(Root)`. Replace event-local selector chains with `{ target: targets.root.Ready, from: ({ event }) => ({ value: event.value }) }`, and use `update` for retained state data. `initial`, `history`, `none: true`, `guard`, and `reenter` express their respective operations explicitly.

  Register `effects`, `streams`, `timers`, `logic`, and `children` inside `Machine.make`, then invoke them with `{ src, input?, onDone?, onFailure?, onElement?, onSnapshot? }`. Required inputs and reachable outcome handlers are checked from the source types; unused sources do not add service requirements. Pass lazy Effect and Stream values directly, or use a function with one required input and provide an input mapper.

  Declare named `branches` in `make` for conditional outcomes, queued commands, or nested construction. A transition uses `{ branches: "group", resolve }`; its `select` constructors come from the declared destinations. Ordinary transitions stay inline. Full root configuration construction remains available at initialization and history fallback; runtime transitions use explicit destinations and retained owner updates. Devtools, testing, React integrations, and lint rules follow the new declarations.

### Patch Changes

- a10e9be: Clarify declarative guards in the machine documentation and add a checked example of guarded state construction.

  Improve internal typing and organization for machine definitions, execution strategies, snapshot validation, and Cluster contracts. Existing public APIs and machine behavior remain unchanged.

## 0.33.0

### Minor Changes

- 3255f24: Construct atomic destination and retained-owner updates with `.updating(owner).from(({ current, event }) => ({ target, update }))`, or use `.decoded(...)` for decoded values. Both values are complete replacements; `.resolve(...)` remains available for explicit configuration builders and commands. Value updates and atomic transitions now support `.guard(...)`, declining before construction and commands while preserving ancestor fallback.

  Use chainable `.reenter()` before `.from(...)`, `.decoded(...)`, or `.resolve(...)` to force source exit and entry. Replace `.resolve(callback, { reenter: true })` with `.reenter().resolve(callback)` and omit reentry entirely when it is false. Named branching transitions use `.branches(...).reenter().resolve(...)`. The redundant-resolver lint rule preserves these modifiers when simplifying default construction.

## 0.32.0

### Minor Changes

- 1160040: Model each machine with one `Machine.state` root, passed to `Machine.make({ root })`. Root `fields` support data-only machines and shared data that survives child transitions. Replace the former top-level state map with a root descriptor, put child handlers under `handle({ states })`, and use `initial` for root values or `initialConfiguration` for a complete startup override. Add direct target construction, non-reentering `self.update`, and guards with ancestor fallback. Construct local event protocols from field records or import existing schemas with the explicit `FromSchemas` constructors.

  Render typed state paths with React `MachineState` and own isolated instances with `createMachineContext(AtomMachine.factory(machine))`. Providers capture startup input without subscribing to state. Replace Atom bridge `.state` reads with `.result` or path selectors; `.snapshot` retains runtime status. Core `MachineRef.state` remains available. Testing runs and probes accept public deferred event inputs and record decoded receipts.

  Encoded snapshots use version 2 and include the root at path `""`; explicitly migrate older persisted snapshots before decoding. Replace removed `Machine.Emit`, `Machine.Emits`, `Machine.EmitOf`, and `Machine.PseudoStateAnnotations` aliases with `EmittedEvent`, `EmittedEvents`, `EmittedEventOf`, and `SchemaLessStateAnnotations`.

### Patch Changes

- 163be91: Align `Machine.can` types with its existing support for public and internal events. Querying an internal event does not make it sendable through `MachineRef.send`. Preserve interruption during snapshot encoding and decoding, validate reused event and emission values, and capture machine definitions independently of caller mutations.

  Make `MachineTest.verify` lazy and compare decoded values without lossy JSON serialization. Serialize concurrent devtools refreshes, stop watcher work with its server scope, and prevent lint rules from matching shadowed machine bindings.

## 0.31.2

### Patch Changes

- 65e4722: Fix initial choice resolvers so schema-backed `containingState` and `ancestors` are decoded before the choice runs.

  This makes `.from(...)` state construction behave the same for transient initial choices as it does for ordinary active-state entry.

## 0.31.1

## 0.31.0

### Minor Changes

- 9ec7ef4: Add `AtomMachine.can` for reactive event-acceptance queries with lifecycle-aware failures and stable derived atom identity.

  Declare a projection once from a concrete event or an atom containing a changing event, then apply it to compatible machine bridges:

  ```ts
  const submitAllowed = AtomMachine.can(AuthEvents.Submitted());
  const canSubmitAtom = submitAllowed(authMachineAtom);
  ```

## 0.30.0

### Minor Changes

- d1f921c: Add `Machine.can` for testing whether a concrete public event would select a transition from a snapshot. It preserves schema failures, honors declinable handlers and hierarchy, and does not execute transition lifecycle or collected work.

  Add `AtomMachine.factory` and bound `factory` for reusable, fully inferred machine bridge constructors. Every call creates a fresh lazy bridge, while `ReturnType<typeof constructor>` preserves the exact machine and bound runtime error types.

## 0.29.0

### Minor Changes

- d739ebd: Add `@typeonce/effect-machine-react` with `useMachineAtom` for owning and mounting one stable machine atom without subscribing its React owner to machine state.

  Typed state-path projections now return the same atom for repeated calls with the same machine and path. Descendants can select state-owned data directly during render:

  ```tsx
  const machine = useMachineAtom(() => MachineAtoms.make(AuthMachine, input));
  const editing = useAtomSuspense(
    AtomMachine.selectSnapshot(machine, "Editing")
  ).value;
  ```

  Startup input is captured when React creates the owner. Send an event to update the running workflow, or change the owner's React key to replace the machine.

## 0.28.0

### Minor Changes

- 9aab73e: Add `AtomMachine.family` and `AtomMachine.familyChild` for keyed machine atoms that retain their machine bridge and use weak family values when the runtime supports them.

  The machine startup input is the root family key. Define each public readonly or writable atom once, then look it up directly from React without `useMemo`:

  ```ts
  const processAtoms = AtomMachine.family(processMachine, {
    atoms: {
      details: AtomMachine.select("Processing"),
      send: (machine) => machine.send,
    },
  });
  ```

  Root and child selectors now also support data-last calls such as `AtomMachine.select("Processing")(machine)`.

## 0.27.1

## 0.27.0

## 0.26.2

## 0.26.1

## 0.26.0

### Minor Changes

- 4130963: Add `@typeonce/oxlint-plugin-effect-machine` with recommended rules for redundant default resolvers, asynchronous planning callbacks, and one-use intermediate `Machine.make(...)` definitions.

  All three Effect Machine packages now release at the same version.

### Patch Changes

- 806d2fd: Upgrade the exact Effect peer dependency and companion Effect packages to `4.0.0-rc.112`.

## 0.25.0

## 0.24.0

### Minor Changes

- eda432c: Add planner-backed simulation sessions to the web visualizer. Machine and event inputs are rendered as fields from their Effect schemas, including type and constraint metadata, nested objects, arrays, unions, enums, literals, booleans, strings, and numbers. Browser constraints provide immediate feedback, while authoritative Effect Schema failures are mapped back to their fields. Each isolated step uses the real Effect Machine planner and shows selected branches, concrete topology changes, raised and emitted events, planned commands, completion, and output as a structured trace.

  Expose `Machine.inputEventSchemas` so inspection tools can describe or construct valid public events without reaching into the opaque event protocol. Planning evaluates synchronous statechart callbacks but does not commit commands or start runtime activities. Schema and planning failures remain visible beside the machine topology.

## 0.23.0

### Patch Changes

- f90b37d: Move the published package into an Effect-style workspace without changing its public exports.
- f90b37d: Release `@typeonce/effect-machine` and `@typeonce/effect-machine-devtools` at the same version. Install matching versions so the devtools inspection protocol and machine model remain compatible.

## 0.22.0

### Minor Changes

- 6d080f5: Make state construction modes explicit and allow one topology target to replace a retained valued owner atomically.

  Valued builders are no longer callable. Replace `target(value)` and nested `builder(value, ...)` calls with `.decoded(value, ...)`; keep `.from(input, ...)` for schema make input. Plain state-update resolvers now expose the decoded owner as `current` and its construction builder as `owner`, replacing the previous `ancestors` plus `target` pattern.

  Declare a combined transition with `.updating(ownerSelector)`. The resolver must finish destination construction with `.update(...)`, so the owner replacement cannot be omitted:

  ```ts
  to.local
    .SavingPlan()
    .updating(to.branch.Ready)
    .resolve(({ current, owner, target }) =>
      target
        .from({ request })
        .update(owner.decoded(new Ready({ ...current, notice: null })))
    );
  ```

  Transition inspection and retained microsteps now include an `updates` array naming replaced owners.

## 0.21.0

### Minor Changes

- 473aa78: Add `to.local.update(...)` and `to.branch.<path>.update(...)` for replacing an active compound or parallel state's value without reconstructing its active descendants.

  Updates accept decoded values through `target(value)` or schema make input through `target.from(input)`. They preserve descendant configuration and state-owned work by default, support named branches and declinable resolvers, and expose the updated owner through transition inspection.

## 0.20.0

### Minor Changes

- 782c6ba: Add process-owned child machine spawning for runtime-sized child sets.

  Use `Machine.childFamily(machine)` to bind a child machine once, then call
  `children.spawn(Family(id), { input })` inside an invoked Effect. Successfully
  started children survive owner state changes and remain addressable through
  machine references and `AtomMachine` until they stop or their parent stops.

  `Logic.Scope.spawn` accepts the same child descriptors for lower-level process
  logic. Dynamic spawn calls retain child input, startup failure and service
  inference, and check the child's declared parent protocol.

## 0.19.1

### Patch Changes

- 9377142: Upgrade the exact Effect peer dependency and companion Effect packages to `4.0.0-rc.111`.
- 3348d88: Add focused guides for statechart modeling and Effect Atom ownership in React applications, and publish the statechart guide on the documentation website.

## 0.19.0

### Minor Changes

- b1a1f75: Make `Machine.encodeSnapshot` return a canonical JSON representation or fail
  with `MachineSchemaEncodeError`. Encoded state values, completion outputs, and
  history values are now typed as `Schema.Json`; rich schema values use their
  canonical JSON codecs, while cycles and other non-JSON values fail at the
  machine boundary instead of causing a later serialization crash.
  Declared `Schema.Void` and `Schema.Undefined` completion outputs now use their
  canonical `null` encoding; an omitted output is reserved for final states that
  do not declare an output schema.

  `ClusterMachine.make` now requires JSON-encoded state, completion-output, and
  public input-event schemas. Keep process-local capabilities in services,
  adapters, or internal events, and give transported values an explicit JSON
  codec. Cluster snapshot encoding failures are reported as
  `SnapshotEncodeFailure` without advancing the checkpoint.

  `MachineTest.observedGraph` continues to support process-local state. Its node
  `encoded` field is now optional: portable snapshots retain their canonical JSON
  form, while non-portable snapshots use local structural identity and omit it.
  Snapshot encoding failures no longer appear in the operation's error channel.

### Patch Changes

- 928017e: Upgrade the exact Effect peer dependency and companion Effect packages to `4.0.0-rc.110`.
- f4f9bdf: Document the nested configuration and callback APIs used by `Machine.states`, event protocols, `Machine.make`, `Definition.handle`, execution, transitions, and state invocation.

  The documentation site now presents those core authoring APIs on a standalone guide-reference page while keeping module pages focused on public exports. Parameters remain grouped under their point of use with searchable signatures, lifecycle contexts, target semantics, defaults, source links, focused examples, and a complete nested page outline. Redundant configuration headings are omitted, and each parameter is presented as a named API block with its signature, description, and attached source link. Long signatures stay contained within their documentation blocks across responsive layouts.

## 0.18.0

### Minor Changes

- 9e54de3: Add consumer-facing state and startup-input extractors. `Machine.Snapshot`, `Machine.Value`, and `Machine.SnapshotAt` accept either the object returned by `Machine.states` or a machine definition, while preserving exact path validation and excluding control-only paths from `Value`.

  `Machine.Machine.Input<M>` now extracts the decoded startup value and is `never` when the machine uses `Schema.Void`. Code that needs the startup schema should migrate from `Machine.Machine.Input<M>` to `Machine.Machine.InputSchema<M>`; code that previously used `Machine.Machine.Input<M>["Type"]` can use `Machine.Machine.Input<M>` directly.

- d6d19c1: Replace `Machine.invoke` and its object-configuration helper types with state-local fluent invocation chains. Select an Effect, Stream, timer, process logic, or child from the handler's `from` parameter, then handle every reachable lifecycle channel before returning the chain:

  ```ts
  machine.handle({
    Loading: {
      invoke: (from) =>
        from
          .effect("load", () => loadUser())
          .onDone((to) => to.full.Ready())
          .onFailure((to) => to.full.Failed()),
    },
  });
  ```

  Return an array of completed chains for multiple activities. Sources and child descriptors remain reusable, while keeping the invocation declaration local preserves exact owner-state, event, parent, output, failure, element, snapshot, and service inference.

## 0.17.0

### Minor Changes

- 600149b: Make owning-machine requirements explicit and statically safe. Declare `parent: Machine.parent(ParentEvents)` for a child-only machine; its behavior receives a non-optional `parent`, compatible owners are checked when the child is invoked, and independent root APIs reject the machine.

  Replace `parentEvents: ParentEvents` with `parent: Machine.optionalParent(ParentEvents)` when the same machine must remain valid as either a root or a child. Optional declarations retain the previous `parent | undefined` behavior. Machines without a parent declaration no longer expose `parent` in schema-first behavior contexts.

- a5c910a: Make definition-time topology instructions immutable values. Use `to.none`, declared `.initial` and history properties, and `to.local.with` without an empty call; state and choice destinations such as `to.full.Running()` remain callable.

  Author machine startup through the same target-first grammar: `initial: (to) => to.Flow.initial.resolve(...)`. The selector is captured once and its resolver remains lazy until initial planning.

  Remove `Machine.targetless` and the `{ target: Machine.targetless, resolve }` shorthand. Use `(to) => to.none` or `(to) => to.none.resolve(...)`; block-bodied targetless resolvers may omit an explicit `return undefined`.

- 64f4e36: Replace `Machine.transition(...)` with fluent transition selectors supplied directly to inline handlers. Select a target and optionally attach its resolver, reentry, or named branches without an intermediate wrapper:

  ```ts
  const handlers = {
    Start: (to) =>
      to.full
        .Running()
        .resolve(({ event, target }) => target.from({ count: event.count })),

    Route: (to) =>
      to
        .branches({
          running: { target: to.full.Running() },
          done: { target: to.full.Done() },
          unchanged: { target: to.none },
        })
        .resolve(({ event, select }) =>
          event.cached ? select.done.from() : select.running.from()
        ),
  };
  ```

  Use `.reenter()` for resolver-free reentry, or pass literal `declinable: true` to `.resolve(...)` when the resolver must receive `decline()`. Bare targets are accepted only when their schemas support default construction.

  Remove the machine-definition `.invoke(...)` method. Use `Machine.invoke(...)` in every state; it now retains the owning state, event, parent-event, output, error, element, snapshot, and service inference directly inside `handle(...)`.

- 752a0b2: Add opt-in declinable transitions for conditional statechart dispatch.

  Set `declinable: true` on `Machine.transition` to expose a typed `decline()` resolver capability. Declining selects no transition, discards operations enqueued by that resolver, and lets hierarchical event or eventless dispatch continue with the next eligible ancestor. `target.none()` remains handled and continues to consume the trigger.

  Declining a completion or invocation outcome ignores that lifecycle occurrence because those triggers do not dispatch to ancestor handlers.

  Static transition definitions now expose `acceptance: "required" | "declinable"` alongside their exact target branches. Choices and initial routing remain total and reject declinable transitions.

### Patch Changes

- 7233677: Fix `AtomMachine` selectors so machines and invoked children with declared emitted events retain typed state selection and matching after `make` or `bind`.

## 0.16.0

### Minor Changes

- 1ca9af3: Replace conditional `cases` and `otherwise` transitions with named `branches`. Each branch declares one static target, while the required synchronous `resolve` function uses ordinary TypeScript control flow to return a typed `select` builder.

  ```ts
  Machine.transition({
    branches: (to) => ({
      moving: { target: to.local.Running() },
      unchanged: { target: to.none() },
    }),
    resolve: ({ event, select }) =>
      event.axis === 0
        ? select.unchanged()
        : select.moving.from({ startedAt: event.at }),
  });
  ```

  Branch keys are stable inspection, visualization, trace-verification, and coverage identities. Optional branch titles remain presentation metadata.

- 7bb9a45: Add `stream` sources to `Machine.invoke`. Stream values are handled through the typed `onElement` transition one committed parent macrostep at a time, while completion and typed failures use `onDone` and `onFailure`. Leaving the owning state interrupts the Stream and runs its finalizers.

  Add the direct `{ target: Machine.targetless, resolve }` transition shorthand for handlers that keep the current configuration and only enqueue commands.

## 0.15.0

### Minor Changes

- b94fee1: Make `handle` a one-shot implementation boundary. `Machine.make(...)` now returns a `Machine.Definition`; calling `handle(...)` returns a `Machine` without another `handle` method.

  To create multiple implementations, call `handle` independently on the original definition. Migrate chained calls by combining their state configurations into one handler tree.

- 1d44195: Add `Machine.state` for topology that is genuinely reused at multiple mounts, plus definition-bound `States.path(...)` and `Machine.Snapshot<typeof States>` helpers for checked finite path families and snapshot queries.

  Rename `Machine.defineStates` to `Machine.states`. Migrate by replacing `Machine.defineStates({...})` with `Machine.states({...})`; one-off topology should remain inline in that complete state definition. The returned state tree is now an immutable structural capture, so repeated mounts do not retain shared caller-owned configuration objects.

### Patch Changes

- 4dd8d24: Fix `Machine.invoke(...)` inside `.handle(...)` so invocation sources and lifecycle handlers receive the owning machine's typed `self` and `parent` protocols.

  Event protocol examples now pass tagged unions directly to `Machine.events`, `Machine.internalEvents`, and `Machine.emittedEvents`, avoiding throwaway schema bindings.

## 0.14.1

### Patch Changes

- e54803e: Fix `to.local.with()` so schema-backed compound scopes can select and rebuild their local value from both direct handlers and nested invoke outcomes.

  Expand the inspection examples with text and Mermaid state diagrams built from `Machine.stateNodes`, `Machine.initialDefinition`, `Machine.transitionDefinitions`, `Machine.activityDefinitions`, and live configuration. The examples render concrete conditional branches, reentry, choices, history and final states, activities, and safely escaped user-defined labels.

## 0.14.0

### Minor Changes

- 4554c4d: Make `MachineTest.coverage` report transition definitions and their exact branches separately. Read definition coverage through `coverage.transitions.definitions` and conditional branch coverage through `coverage.transitions.branches`.

  Replace the `targetBounds` verification law group with `definitions`. The new laws validate the declared startup root, transition registration, retained `branchIndex`, and the selected branch's exact target kind and scope.

- a4cd309: Add exact `transitionCoverage` to `MachineTest.Exploration`. Coverage includes startup and every concretely planned event, including state-limit candidates, while unplanned depth- and transition-limit frontiers remain misses.
- 324ae69: Retain exact static and runtime transition evidence for testing and visualization. Transition branch inspection now includes the selected target kind and scope, retained planner transitions identify the zero-based branch that executed, and `Machine.initialDefinition` exposes the root startup selection without executing its resolver.

  Use `branchIndex` to associate a retained transition with the corresponding entry in `Machine.transitionDefinitions(machine).branches`. Direct transitions use index `0`; conditional cases retain their declaration index and `otherwise` follows the final case.

- 2c67924: Require `Machine.transition` for every machine transition and capture each possible target as static machine topology. Direct transitions declare `target` and `resolve`; conditional transitions declare titled `cases` whose `when` functions return `Option`, plus an explicit `otherwise` branch. The selected target builder and conditional match value are inferred in each resolver.

  Initial state construction now uses the same `target` and `resolve` shape, restricted to the machine's declared initial state. Replace process logic previously created with `Machine.transition` by `Machine.logic`, and replace function handlers, target upper-bound lists, and `States.initial` construction with the explicit transition and initial target selectors.

- 944cdb5: Allow conditional `Machine.transition` definitions to infer any number of heterogeneous cases. Define `cases` with its locally supplied `branch` constructor so each predicate match and selected target remain exact in the corresponding resolver:

  ```ts
  Machine.transition({
    cases: (branch) => [
      branch({
        title: "cached",
        when: ({ event }) => event.cached,
        target: (to) => to.full.Ready(),
        resolve: ({ match, target }) => target.from({ data: match }),
      }),
    ],
    otherwise: {
      target: (to) => to.full.Loading(),
      resolve: ({ target }) => target.from(),
    },
  });
  ```

  Replace each object previously written directly in the `cases` array with `branch({ ... })` inside the `cases: (branch) => [...]` factory. Direct transitions and `otherwise` keep their existing shape.

- 64094df: Make `MachineTest.verify` accept startup roots reached through exact retained initial-choice routes and reject retained targets whose choice, initial, or history resolution is inconsistent with their selected static branch. Resolution failures are reported as `definitions.resolution`.

## 0.13.0

### Minor Changes

- 0ca9134: Upgrade the exact Effect peer dependency and companion Effect packages to `4.0.0-rc.109`.
- aa4947f: Require every `Machine.invoke` `effect` source to be a factory evaluated when its owning state is entered. This gives lifecycle callbacks immediate output and failure inference while making Effect construction timing explicit.

  Wrap previously direct Effects in a zero-argument function:

  ```ts
  Machine.invoke({
    id: "load",
    effect: () => load,
    onDone: ({ output, target }) => target.none(),
  });
  ```

- 34a9a26: Add typed declared-initial entry to compound and parallel transition targets.

  Use `target.full.opened.initial()`, `initial(value)`, or `initial.from(input)` to enter the initial configuration declared by `Machine.defineStates`; the same operation is available through compatible `local` and `branch` target scopes. Schema-valued implicit children are constructed by `initialize: ({ builder }) => ...`, including fluent completion of every valued parallel region. Missing initializers are reported at `handle(...)`, and `.from` validation remains a typed `MachineSchemaDecodeError` during planning.

  State handler `initial` and its `StateInitial*` utility types have been replaced by `initialize` and `StateInitialize*`. Migrate compound initializers from `initial: () => new Child(...)` to `initialize: ({ builder }) => builder(new Child(...))`, and parallel initializers from returned value records to chained region builders.

- c8728e5: Add live, root-scoped machine inspection through `Machine.prepare(machine).inspection` and `AtomMachine.inspection(machineAtom)`.

  The hot Effect `Stream` observes ordered creation, initialization, mailbox delivery and processing, state changes, emissions, Effect and timer activities, and termination for a prepared root and all locally owned descendants:

  ```ts
  const prepared = yield * Machine.prepare(machine);

  yield *
    prepared.inspection.pipe(
      Stream.runForEach((event) =>
        Console.log(event.sequence, event.subject.id, event._tag)
      ),
      Effect.forkScoped({ startImmediately: true })
    );

  const ref = yield * prepared.start;
  ```

  Inspection is non-replayed, never fails, and completes with the root. Its session ids and ordering are local to one prepared ownership tree; distributed identity and delivery remain an Effect Cluster concern.

## 0.12.0

### Minor Changes

- 9798994: Rename the minimal inter-machine reference types so they use machine terminology and remain distinct from Effect Cluster concepts.

  ```ts
  Machine.ActorRef<Event>; // before
  Machine.MachineTarget<Event>; // after

  Machine.ActorContext<InputEvents, ParentEvents>; // before
  Machine.MachineReferences<InputEvents, ParentEvents>; // after
  ```

  The inferred `self` and `parent` fields and all runtime behavior are unchanged.

## 0.11.0

### Minor Changes

- 2a84cd2: Add `Machine.prepare` for composing snapshot and emission streams before a machine initializes, while keeping `Machine.start` as the one-step convenience.

  ```ts
  const prepared = yield * Machine.prepare(machine);
  yield *
    prepared.emissions.pipe(
      Stream.runForEach(handleEmission),
      Effect.forkScoped({ startImmediately: true })
    );
  const ref = yield * prepared.start;
  ```

  AtomMachine emission streams use the same preparation boundary, and machine definitions now expose `definition.invoke(...)` so invocation `self` and `parent` references use the exact public input and `parentEvents` protocols.

## 0.10.0

### Minor Changes

- b7004c2: Make `Machine.events` and `Machine.internalEvents` definition-time protocol descriptors that are passed directly to `Machine.make`. The descriptors expose type-safe deferred constructors while retaining their schemas privately, so applications can export the event API without exporting schemas or reaching for throwing schema `.make` methods.

  ```ts
  const Events = Machine.events(PublicEvent);
  const InternalEvents = Machine.internalEvents(InternalEvent);

  const machine = Machine.make({
    states: States.states,
    events: Events,
    internalEvents: InternalEvents,
    initial: () => States.initial.Idle.from(),
  });
  ```

  Remove the eager schema-based `Machine.event` constructor. Pass complete decoded event objects directly to APIs that intentionally retain values, such as manual model-testing scenarios or transport messages.

- cb137a7: Add `target.none()` for explicit targetless transitions. Every installed transition handler now returns a concrete target or `target.none()`; declared `targets` remain an upper bound on concrete destinations and never exclude `target.none()`.

  Remove `Machine.retag`. To reuse compatible fields across sibling states, destructure away the source discriminator and construct the destination through its target builder:

  ```ts
  const { _tag: _, ...fields } = state;
  return target.local.Saving.from({ ...fields, attempt: 1 });
  ```

- 62e2281: Separate actor inputs from outward notifications. Declare emissions with `Machine.emittedEvents`, publish them with `emit`, and observe the hot, non-replaying `MachineRef.emissions` stream. Children declare the public inputs they expect from their owner through `parentEvents`, then communicate explicitly with the typed, optional `parent` actor reference:

  ```ts
  const Emissions = Machine.emittedEvents(Progress);
  const ParentEvents = Machine.events(Completed);

  const worker = Machine.make({
    // ...
    emittedEvents: Emissions,
    parentEvents: ParentEvents,
  }).handle({
    Working: {
      entry: ({ parent }, enqueue) => {
        enqueue.emit(Emissions.Progress({ value: 0.5 }));
        if (parent !== undefined) {
          enqueue.sendTo(parent, ParentEvents.Completed({ value: 42 }));
        }
      },
    },
  });
  ```

  Handler contexts also expose typed `self`; invoked-child composition checks that every `parentEvents` case is accepted by the parent. This release renames structural handler ancestry to `containingState` and `ancestors`, supports zero-payload event and emission constructors with `()`, and exposes root and child emission streams through AtomMachine.

## 0.9.0

### Minor Changes

- d471d42: Add `Machine.events(machine)` and `Machine.internalEvents(machine)` as the standard way to construct protocol events.

  The returned tag-keyed constructors preserve schema make inputs and defer decoding until machine delivery, so invalid values fail with `MachineSchemaDecodeError` through planning or the running machine instead of throwing at the construction call site.

- 59580de: Replace `Machine.invokeEffect`, `Machine.after`, `Machine.invokeMachine`, and `Machine.effect` with one inline `invoke` lifecycle object API and a zero-runtime `Machine.invoke` inference helper.

  Choose an `effect`, `after`, `logic`, or `child` source and handle typed outcomes directly with `onDone`, `onFailure`, and `onSnapshot`. Lifecycle handlers can now transition the owning state without routing results through mapped machine events.

  State-dependent Effect sources infer their owner state, output, error, and service requirements together without a manual return annotation.

## 0.8.0

### Minor Changes

- e02dba3: Allow active states to omit `schema` when they own no data. Schema-less atomic, compound, parallel, and final states keep full control-flow semantics while exposing value-free `.from(...)` builders, `undefined` handler state, and snapshot-only query APIs.

  ```ts
  const States = Machine.defineStates({
    Form: {
      initial: "Editing",
      states: { Editing: {}, Saving },
    },
  });

  States.initial.Form.from((form) => form.Editing.from());
  ```

## 0.7.0

### Minor Changes

- b192484: Allow `Machine.defineStates` query helpers to inspect an extracted
  snapshot subtree. Paths remain absolute and type-safe, but `get`,
  `getSnapshot`, and `matches` can now continue from a snapshot selected
  earlier instead of requiring the complete root snapshot.

  ```ts
  const readySnapshot = States.getSnapshot(snapshot, "Ready");

  if (Option.isSome(readySnapshot)) {
    States.get(readySnapshot.value, "Ready.editor");
    States.matches(readySnapshot.value, "Ready.editor.Editing");
  }

  const editorSnapshotAtom = AtomMachine.selectSnapshot(
    machineAtom,
    "Ready.editor"
  );
  ```

  Add equality-aware `AtomMachine.selectSnapshot` and
  `AtomMachine.selectSnapshotChild` combinators for reactive consumers that
  need the complete logical snapshot subtree instead of only its state value.
  The selected atoms retain nested topology, suppress structurally equal
  updates, and produce `Option.none()` while the path or invoked child is
  inactive.

## 0.6.1

### Patch Changes

- efc4f2f: Reduce pull request performance-check latency while preserving focused type,
  runtime, and memory regression coverage.
- a6774a0: Include the original TypeScript sources in the published package.

## 0.6.0

### Minor Changes

- e786835: Upgrade Effect and the companion Effect packages from the beta release line to `4.0.0-rc.108`.

### Patch Changes

- 449984b: Upgrade the XState v6 performance comparison to `6.0.0-alpha.36`.

## 0.5.1

### Patch Changes

- a23463c: Complete the interactive examples, align example state construction with the recommended API, and restructure the README around the current usage patterns.

## 0.5.0

### Minor Changes

- f3e1e78: Add reusable runtime invariants, law-oriented causal command verification, and
  an explicit planner/runtime agreement check. Causal probe microsteps now retain
  stable public snapshots even when the optimized runtime reuses internal state.
- 0dbb538: Add state, step, and trace invariants for checking application semantics over planner traces, including machine-inferred builders, conditional observation requirements, structured reports, and property-test assertions. Add bounded breadth-first exploration with state-dependent event representatives, shortest witnesses, explicit truncation frontiers, and fail-closed reachability assertions. Add testing-only runtime probes with acknowledged event delivery so tests can causally inspect ignored, targetless, changing, and failed live macrosteps without adding a production `sendAndAwait` API.
- c01c7d2: Add explicitly named causal and enqueue-oriented runtime command runners. Causal command tests now retain an exact probe step for every processed send, support probe-bound asynchronous waits, attribute processing failures to the submitted command, and format replayable causal transcripts. Deprecate the ambiguous `runRuntimeCommands` and `formatRuntimeTranscript` names in favor of their explicit enqueue-oriented replacements.

### Patch Changes

- ea7c522: Add Effect-compatible TypeDoc API reference generation and a lightweight static reference website with module navigation, declaration pages, source links, responsive layouts, and local search. Document the public API with library-native version metadata and focused examples for the primary machine, persistence, testing, reactivity, and Cluster workflows.

## 0.4.0

### Minor Changes

- d02dacb: Add an Effect-native `@typeonce/effect-machine/testing` entrypoint with schema-derived scenarios, replayable planner traces, independent statechart law and finite-model verification for compound, parallel, and history states, trace coverage, observed Effect graphs, and live runtime command models.

  Expose retained planner transition evidence and correct reentry boundaries, simultaneous parallel target application, and recorded nested-history restoration through inactive ancestors.

  Model finite transitions through one discriminated `event | always | done` trigger representation, with independent stabilization, completion ordering, cycle detection, generated mixed-trigger models, managed-runtime differential checks, and activity-lifecycle command verification. Hand-authored finite models now migrate event transitions from `{ source, event, ... }` to `{ source, trigger: { type: "event", event }, ... }`.

- 4d6e7b0: Replace Effectful state transition, lifecycle, choice, history, and initial
  callbacks with a synchronous `(state, event) => [nextState, commands]` core.
  Callbacks may enqueue only typed `raise`, `emit`, `sendTo`, and `stop`
  operations; asynchronous work remains available through invoked Effects,
  actors, and child machines.

  Remove `Machine.action`, `Machine.runtime`, and `Machine.runActions`. Planning
  now returns closed actor `commands`, while managed runtimes execute those
  commands around state publication and typed emission delivery.

- f8fa4e3: Add first-class logical snapshot resumption with `Machine.resume`, plus lazy
  `AtomMachine.resume` and bound-runtime integration. Resumed machines validate
  decoded snapshots, preserve logical history and completion metadata, and create
  fresh managed invokes, children, scopes, and timers without replaying historical
  statechart work.
- 6809080: Add public getters for inspecting compiled state nodes, registered transition handlers, declared transition targets, and the active state configuration of a snapshot. Event, eventless, and completion handlers may declare an upper bound of target paths that is checked against inferred and runtime results.

  Represent compiled state-node inspection as a six-way discriminated union so atomic, compound, parallel, final, history, and choice metadata narrow without impossible field combinations.

- 2e45e12: Expose a captured full machine snapshot to event, eventless, and completion transition contexts; add serializable state-owned activity inspection for invokes, timers, and child machines; and surface resolved Effect Schema annotations plus descriptive pseudo-state annotations through state-node inspection.
- 1312de1: Add first-class, type-safe choice pseudo-states with Effectful resolvers,
  inspectable target bounds, stable-snapshot exclusion, and MachineTest trace,
  coverage, verification, generated-model, and reference-model support.

### Patch Changes

- 9f1bf76: Batch lossless ordered snapshot publications across each synchronous compiled machine drain segment and share the compact process context through prototype methods.
- ea1ea8e: Reduce the retained memory of invoked machines by running the original child logic with a compact guarded `sendParent` channel instead of allocating a wrapper process for every invocation.
- 5656f41: Fix first-use nested history defaults by requiring a complete source-independent configuration containing the history owner and using it to rebuild inactive compound and parallel ancestors.
- 8fe6e7b: Consolidate generic and compiled state-scoped invocation lifecycle handling behind one owner-local child registry, preserving duplicate detection, stale callback isolation, and path-scoped teardown without changing the public API.
- 69f1c20: Reuse the validated statechart configuration while draining queued event batches, avoiding repeated snapshot normalization without retaining the cache while a machine is idle. Canonicalize history snapshot paths in machine document order so batched and public planning produce identical snapshots.
- b7ea7a5: Capture event dispatch definitions when handlers are registered and make compiled execution fall back safely when a state configuration contains unknown semantics.
- 881575b: Decompose machine topology, schema protocols, configurations, snapshot serialization, command execution, semantic planning, and compiled execution plans into explicit internal modules without changing runtime behavior or public types.
- 5d37ead: Reduce compiled-machine lifecycle and retained-memory overhead by using owner-local terminal arbitration while preserving public completion, cleanup, and first-terminal-wins semantics.
- 2d6a76e: Organize public, internal, testing, and unstable modules into Effect-shaped directories without changing package entrypoints. Add a TypeScript-resolved architecture check that enforces dependency direction, test boundaries, acyclic runtime imports, and internal naming conventions.
- 7bc3abf: Reduce retained machine memory by sharing immutable zero-input execution descriptors across process instances while preserving per-instance invoke state.
- 8151b3a: Suspend compiled statechart workers while their mailboxes are idle and start an
  on-demand drain when an event arrives. This reduces retained heap for idle
  machines and invoked families without changing event ordering, terminal
  arbitration, or the public machine API.
- 74362e3: Skip child-registry allocation for statecharts that cannot invoke child processes, while preserving empty child lookup, observation, send, and stop behavior.
- 7ac8ddd: Remove unused internal declarations, imports, and type assertions, and enforce unused-local and unchecked-index diagnostics during type checking.
- 7193025: Keep `MachineTest.run` service-free for machines with invoked effects, matching the pure `Machine.planInitial` and `Machine.plan` APIs it uses internally.
- 12845fe: Separate the public Machine, MachineTest, AtomMachine, and ClusterMachine contracts from their internal implementations. Enforce designated implementation seams and explicit public function signatures through the architecture check without changing the package API.
- 1e4eab6: Run eligible compound and parallel statecharts on a compact indexed configuration with precompiled numeric topology and event dispatch. Public snapshots are materialized only at process boundaries, reducing per-event configuration work while preserving schema validation, raised-event stabilization, transition conflict rules, resume behavior, and the public machine API.
- d602202: Compact running machine workers into a single generator loop and allocate emitted-event runtime closures only when a machine emits, reducing idle heap and improving event throughput without changing scheduler yield semantics.
- 80b3e73: Compact invoked-child session bookkeeping into an atomic runtime table, reducing parent and child lifecycle overhead without changing invoke ordering or race protection.
- fc9989b: Run compiled statecharts on a compact, class-backed process kernel that shares operation implementations and materializes terminal and observation primitives only when used. This reduces retained memory and improves runtime throughput while preserving the general `Machine.logic` process contract, lifecycle arbitration, child cleanup, and public `MachineRef` API.
- 1350f10: Run compiled statecharts and their invoked machine children with a single process fiber, reducing lifecycle overhead and idle memory while preserving the general `Machine.logic` runtime contract.
- aa6f95f: Compile eligible machine initial-state normalization, reuse the validated startup configuration, and unify invoked-child ownership with the runtime child registry.
- 1e3a86d: Compile reusable statechart execution metadata and run eligible flat machines through a synchronous specialized planner inside the compact Effect process kernel. This removes per-event Effect wrappers and repeated topology construction while preserving schema validation, raised-event stabilization, lifecycle ordering, observation, interruption, invoked children, and the public planning and machine APIs.
- ad55919: Remove the library-owned eight-level handler-tree inference ceiling. Nested
  handler validation and accumulated state, error, service, choice, history, and
  output evidence now continue until TypeScript's normal compiler limits.
- 1aa746c: Deliver invoked child snapshots directly from the child runtime, removing the replay PubSub and watcher fiber previously retained by every snapshot-mapped invocation.
- 381cfe3: Reduce invoked-child memory and lifecycle overhead by delivering terminal outcomes directly through process supervision and allocating a watcher fiber only for invokes that map active child snapshots.
- b942882: Reduce hierarchical transition overhead by materializing the compiled transition context as a plain object.
- 995bb3b: Let the Effect runtime scheduler control cooperative yielding while draining machine event bursts, preserving runtime scheduler configuration and avoiding a forced scheduler turn after every event.
- a0d06e0: Reduce the retained memory of `childChanges` observers with a compact ordered handoff that avoids replaying complete child-registry snapshots.
- f550ac0: Reduce child lifecycle overhead by reserving child starts atomically and specializing zero- and one-item invoke cleanup without weakening parallel finalization.
- c751d88: Avoid rebuilding a complete configuration for same-state atomic snapshot transitions in the compiled flat executor.
- da95851: Reuse settled startup outcomes, fast-path idle childless startup and stop, and move invoked session coordination onto a compact parent-owned kernel.
- 757c10c: Add local and pull request runtime benchmark reporting for pure planning, end-to-end event drainage, machine lifecycle throughput, and idle-machine memory growth against the compiled package, XState 5, and the published XState 6 alpha.
- f229e7a: Start eligible compiled invoked machines directly from their synchronous initial kernel while preserving per-instance input evaluation, inherited services, scoped ownership, observation, and terminal behavior. Reuse the immutable process descriptor captured by `Machine.invokeMachine` across parent instances.
- 2f7fd0e: Defer construction of a compiled machine's `StoppedError` until its stopped `join` result is observed.
- 27957e2: Initialize eligible compiled machines through the shared synchronous startup kernel while preserving Effect services and invoke lifecycle behavior.
- c6575bc: Reduce runtime planner allocation overhead by reusing compiled schema decoders and state topology paths, deferring effect service allocation until it is needed, and avoiding unused snapshots.
- e60b9d7: Update the required Effect runtime and development integration from `4.0.0-beta.102` to `4.0.0-beta.105`.
- fcddd68: Update the supported Effect 4 beta to 4.0.0-beta.107, preserve schema-arbitrary diagnostics across Effect's new generator factory API, and refresh the XState v6 runtime benchmark baseline to 6.0.0-alpha.31.
- 3848b9b: Allocate child process scopes and observable child registries only when a machine uses child-management capabilities.
- 7ccfe10: Allocate change-observation resources only when a machine's `changes` stream is first consumed, while preserving snapshot replay, terminal completion, and the existing `MachineRef` API.
- 1fa7b71: Use a compact FIFO mailbox for on-demand compiled statecharts while retaining
  Effect Queue for persistent custom process logic. This reduces idle heap for
  machines and invoked families while preserving FIFO delivery, terminal send
  rejection, and wake-up behavior.
- 7c8d86c: Reduce the memory retained by running machines by consolidating process termination into a single supervisor signal.
- fd64615: Reduce managed runtime memory and lifecycle overhead by removing redundant process coordination state, reusing the live runtime service, and allocating invoke management only for machines with invoke definitions.
- 73c1e6d: Reduce child-machine ownership memory by consolidating supervision and registry state, tracking anonymous children without per-child scope finalizers, and allocating child observation resources only when consumed.
- 1e7821a: Reduce child-capable process memory and lifecycle overhead with a compact synchronous registry, while lazily allocating ordered child-change publication only when observed.
- 04ea202: Add `Machine.event` for constructing protocol-owned events that validate once and avoid redundant decoding on repeated delivery.
- 603baaf: Run eligible flat machines on the same indexed execution representation as compound and parallel machines, with a specialized single-root dispatch loop and owner-local state slots. This removes the separate flat configuration executor while preserving schema validation, raised events, immutable public snapshots, resume behavior, and terminal completion.
- d3dc770: Store compiled machine snapshots in an owner-only mutable reference while
  retaining atomic terminal reservation and lazy observation. This reduces
  transition overhead and idle heap without changing the public API, event
  ordering, or terminal behavior.
- 2274b8e: Replace implicit compiled-process capability markers with one typed execution descriptor, make lifecycle states explicit, and centralize snapshot publication at Effect boundaries.
- 1951844: Add direct generic/indexed planner and generic/compiled runtime strategy guardrails, including startup, targetless, reentry, invoke, snapshot-stability, and generated-model coverage. Expand the runtime benchmark suite with hierarchical and parallel planning, observed hierarchical execution, and generic process lifecycle measurements.
- 9eac202: Harden machine execution and definitions while preserving the existing Effect-native API. Self-stop now uses supervisor-owned terminal arbitration without initialization or worker deadlocks; execution adapters consistently reject incomplete output, history, and choice implementations; finite-union event tags narrow correctly; and machine guards verify the runtime brand value.

  State definitions now reject unknown node properties and unsafe state keys at compile time and runtime with path-local diagnostics. Add deterministic lifecycle, adversarial snapshot-codec, type-performance, activity-lifecycle, and planner-versus-runtime verification coverage.

- e7be28f: Compile event dispatch, ancestry lookup, value-only leaf updates, and final-state checks for compound and parallel machines that do not use automatic or lifecycle transitions. Unsupported statechart capabilities continue through the general planner with unchanged semantics.
- 9400d99: Use the compact synchronous teardown path for idle compiled invoked children while preserving ownership cleanup and stopped completion behavior.
- e830c66: Make compiled execution plans expose an honest runtime-only contract, document their owned indexed state, and strengthen differential coverage for mutation-sensitive transitions.
- fc08038: Harden planning, snapshot round trips, and logical runtime resumption for valid typed machines. Initial choices no longer retain abandoned roots, history fallbacks resolve nested choices before snapshot normalization, and the independent finite-model oracle follows nested choice initializers.

## 0.3.0

### Minor Changes

- 1d1f35f: Add fully typed shallow and deep history states. History targets restore schema-validated state values, support typed defaults before the first capture, require only the initializers needed by shallow restoration, preserve parallel configurations, and round-trip through snapshot encoding and decoding.
- e556e63: Add safe `.from` state construction to initial and transition target builders.
  Constructor inputs are resolved through the selected state schema during
  planning, preserving defaults and class identity while reporting validation
  failures as `MachineSchemaDecodeError` values.
- 3646067: Allow state builder `.from()` calls to omit the constructor input when the
  selected schema accepts `{}`. Required fields and compound or parallel child
  selection remain type-safe, and omitted inputs still run through schema
  construction during planning.

### Patch Changes

- 607a0c4: Allow local and branch targets to enter inactive nested parallel states. These
  targets now require a complete selection for every parallel region while
  preserving partial updates for parallel states that are already active.
- ea8e165: Improve compile-time diagnostics for invalid state definitions, event protocols,
  and handler configurations. Errors now retain the relevant configuration shape
  and state path while preserving existing inference and type safety.
- 955663f: Preserve every machine protocol channel when creating bound AtomMachine bridges from deeply composed handled machines. Inline invoked children also retain their exact error, service, event, and output types instead of inheriting erased contextual `any` channels.

## 0.2.0

### Minor Changes

- 1a4a68f: Separate public commands from machine-local events with typed `events` and
  `internalEvents` protocols, unique-tag validation, and public-schema validation
  for Cluster delivery.

  Move finality entirely into state definitions. This is a breaking API change:
  remove `type: "final"` from handlers and declare final states and output schemas
  with `Machine.defineStates`. Handler `context.action` is also removed in favor
  of the single canonical `Machine.action` staging API. Planning and execution
  now require an output implementation for every declared output schema and
  expose discriminated, schema-derived terminal results.

  Add typed helpers for one-shot Effects, timers, staged actions with a returned
  transition value, state retagging, immediate parents, and identity-safe invoked
  child addressing. Add bound Atom runtime factories, fail-aware results,
  equality-aware selectors, and reactive child bridges, while tightening startup
  and protocol error types. Protocol schemas are owned by each machine and rely
  on Effect's schema parser memoization instead of package-level cache registries.
  Reactive child bridge identity uses Effect's standard `Atom.family` primitive.
  Atom selectors now infer exact state paths and values from their bridge snapshot
  and no longer require a separate `DefinedStates` argument.

  Match child descriptors by id and machine identity, and split the old overloaded
  child constructor:
  use `Machine.child(id, machine)` for complete statecharts and
  `Machine.childAddress<Event>(id)` for lower-level process addresses.
  `Machine.invoke` now separates its lifecycle `id` from an explicit typed
  `address`. Remove the direct `AtomMachine.make(runtime, machine)` overload in
  favor of `AtomMachine.bind(runtime).make(machine)`, and make the default child
  Atom startup-error channel `unknown`.
