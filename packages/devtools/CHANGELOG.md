# @typeonce/effect-machine-devtools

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
- 0a4ba8b: The keep-alive request of a `ClusterMachine` is now held for as long as its work runs or its timers wait. It is not replaced periodically, so no crash can fall into the gap of a replacement.
  
  `ClusterMachine` needs `effect` 4.1.5 or later for this. Earlier versions answer the keep-alive request of a Cluster entity after about ten minutes, and a machine whose work runs longer would not come up again after a crash. The packages still accept every stable `effect` 4.x, so a project that uses `ClusterMachine` has to install 4.1.5 or later itself, together with matching `@effect/*` packages.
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

### Patch Changes

- Updated dependencies [c2fb21b]
- Updated dependencies [7d198dd]
- Updated dependencies [7f42114]
- Updated dependencies [d3cfffd]
- Updated dependencies [0879f49]
- Updated dependencies [7011422]
- Updated dependencies [61f50c9]
- Updated dependencies [06cbe55]
- Updated dependencies [b62ceaa]
- Updated dependencies [0cb797e]
- Updated dependencies [0a4ba8b]
- Updated dependencies [0dd0880]
- Updated dependencies [8765c7b]
- Updated dependencies [5867725]
- Updated dependencies [16005a7]
- Updated dependencies [52bb1cd]
- Updated dependencies [587a086]
- Updated dependencies [68ade7e]
- Updated dependencies [500fefd]
- Updated dependencies [2f691d4]
- Updated dependencies [a60b960]
- Updated dependencies [17fb064]
- Updated dependencies [3bc5fa1]
- Updated dependencies [b7a8888]
- Updated dependencies [3f8a5bb]
- Updated dependencies [d47f8be]
- Updated dependencies [4154f9e]
- Updated dependencies [65d7834]
- Updated dependencies [1f967e4]
- Updated dependencies [937a477]
- Updated dependencies [ed66256]
- Updated dependencies [bc46912]
- Updated dependencies [ec20412]
- Updated dependencies [1935ee9]
  - @typeonce/effect-machine@0.48.0

## 0.47.1

### Patch Changes

- Updated dependencies [e94e508]
  - @typeonce/effect-machine@0.47.1

## 0.47.0

### Minor Changes

- d1d9137: Add `MachineTest.check`, `MachineTest.analyze`, and the `effect-machine check` command, so a machine can be verified with one call and no browser.
  
  `check` reports states with no path from the initial state, public events with no handler, nondeterministic planning, planner law violations, invariant failures, and declared branches that were never taken. It derives input and events from the machine's schemas, and each finding from a run includes the events that reproduce it. A report is `"exhaustive"` only when nothing limited exploration; otherwise `limits` says why it is `"bounded"`.
  
  ```ts
  const program = Effect.gen(function*() {
    const report = yield* MachineTest.check(Checkout)
    return report.ok // false when any finding is an error
  })
  ```
  
  From a shell, `effect-machine check src/checkout.ts --json` prints one JSON object and exits with status 1 on any error.
- 17151f2: Remove the target builder types `Machine.Machine.TargetBuilder`, `LocalTargetBuilder`, `BranchTargetBuilder`, `FullTargetBuilder`, and `HistoryTargetBuilder`. No API accepts or returns them since transitions became declarations: name a destination with `target`, `update`, `history`, `initialize`, or `stay` instead, and type a snapshot with `Machine.Machine.SnapshotByIdentifier`.
  
  In the devtools, `MachineWalkthrough.Choice` no longer has a `title` field. It always held the same value as `branchKey`, the `branches` entry as written, such as `target:Paid`. Read `branchKey` instead.
  
  The API reference now describes the current API, including `Machine.make`, `Machine.logic`, `Machine.eventsFromSchemas`, and the transition inspection types.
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

- 7d0e987: Update the devtools file watcher to chokidar 6. The devtools CLI now requires Node.js 22.22 or newer.
  
  Build the Oxlint plugin against `@oxlint/plugins` 1.90.0. The plugin still supports `oxlint` `>=1.80.0 <2`.
- 697c6cb: Install the devtools CLI without pinning a second exact TypeScript or Vite.
  
  `@typeonce/effect-machine-devtools` now depends on `typescript` `>=5.9.0 <7.0.0` and `vite` `^8.1.5` instead of exact versions, so a package manager can reuse compatible versions your project already has. No setup changes are required: the CLI still works when your project uses neither, or uses TypeScript 7.
- Updated dependencies [67f11cc]
- Updated dependencies [573636b]
- Updated dependencies [8f60a45]
- Updated dependencies [5202573]
- Updated dependencies [b24c367]
- Updated dependencies [d1d9137]
- Updated dependencies [8fe38a0]
- Updated dependencies [284608e]
- Updated dependencies [17151f2]
- Updated dependencies [ca51c52]
- Updated dependencies [fda7c8c]
- Updated dependencies [bed3603]
- Updated dependencies [42e2d90]
- Updated dependencies [104f98a]
- Updated dependencies [7ffcab7]
  - @typeonce/effect-machine@0.47.0

## 0.46.0

### Patch Changes

- Updated dependencies [3310fec]
  - @typeonce/effect-machine@0.46.0

## 0.45.1

### Patch Changes

- Updated dependencies [6739e91]
  - @typeonce/effect-machine@0.45.1

## 0.45.0

### Patch Changes

- Updated dependencies [10b1458]
  - @typeonce/effect-machine@0.45.0

## 0.44.0

### Patch Changes

- @typeonce/effect-machine@0.44.0

## 0.43.0

### Patch Changes

- Updated dependencies [c9934ae]
- Updated dependencies [1d6c808]
  - @typeonce/effect-machine@0.43.0

## 0.42.0

### Patch Changes

- Updated dependencies [4e9d412]
- Updated dependencies [36b1c0a]
- Updated dependencies [71d41b9]
- Updated dependencies [5eda754]
- Updated dependencies [edebb70]
  - @typeonce/effect-machine@0.42.0

## 0.41.1

### Patch Changes

- 456c8b8: Accept Effect `^4.0.0` again. Effect 4.0.5 is not required: the `effect`, `@effect/atom-react`, and `@effect/platform-*` requirements return to `^4.0.0`, so projects on any stable Effect 4 release can install this version without upgrading Effect.
- Updated dependencies [456c8b8]
  - @typeonce/effect-machine@0.41.1

## 0.41.0

### Minor Changes

- c0d60f0: Require Effect 4.0.5 or newer. The `effect`, `@effect/atom-react`, and `@effect/platform-*` requirements now accept `^4.0.5`, which includes Effect's fix for repeated rebuilds of derived atoms.

  Upgrade `effect` and any installed `@effect/*` packages to matching 4.0.5 or newer versions.

### Patch Changes

- Updated dependencies [c0d60f0]
  - @typeonce/effect-machine@0.41.0

## 0.40.0

### Minor Changes

- 2d10472: Require stable Effect 4 across the core library, React integration, and devtools. Effect and `@effect/atom-react` peer requirements, and devtools platform dependencies, accept `^4.0.0`.

  Upgrade `effect` and any installed `@effect/*` packages from release candidates to matching stable 4.0 versions. React users must also upgrade `@effect/atom-react` to 4.0.0.

  Use Effect's new import paths in application code: `effect/reactivity`, `effect/cluster`, `effect/rpc`, and `effect/Arbitrary` replace their `effect/unstable/...` paths.

### Patch Changes

- Updated dependencies [2d10472]
  - @typeonce/effect-machine@0.40.0

## 0.39.0

### Patch Changes

- e20e054: Show transition declarations with declared state paths such as `{ target: "Checkout.Review" }` and `{ initialize: … }` in the devtools. `no-async-planning-callback` also checks `initialize` input mappers.
- Updated dependencies [e20e054]
- Updated dependencies [86968b6]
  - @typeonce/effect-machine@0.39.0

## 0.38.1

### Patch Changes

- a3f54ab: Upgrade Effect and companion packages to `4.0.0-rc.117`. Install matching Effect packages when upgrading.
- Updated dependencies [a3f54ab]
  - @typeonce/effect-machine@0.38.1

## 0.38.0

### Minor Changes

- 36dde0f: Upgrade Effect and companion packages to `4.0.0-rc.116`. Install matching Effect packages when upgrading.

  `MachineTest.scenarios`, `finiteModels`, and `runtimeCommands` now produce native `Arbitrary` values from `effect/unstable/arbitrary/Arbitrary`. Custom input, event, and command generators must use that module instead of FastCheck. Use `Arbitrary.schema(schema)` for schema-derived generators, `Arbitrary.array` for sequences, and `Arbitrary.sampleEffect` or `Arbitrary.checkEffect` to sample and check them. In `@effect/vitest`, replace `fastCheck: { numRuns }` with `arbitrary: { runs }`. Generate new replay tokens; earlier FastCheck seeds and paths do not reproduce the same cases.

  Command sequences shrink by removing irrelevant commands while retaining the remaining values. Fix finite-model verification of exit and entry paths when an ancestor's initial choice resolves inside an active compound state.

### Patch Changes

- Updated dependencies [36dde0f]
  - @typeonce/effect-machine@0.38.0

## 0.37.0

### Patch Changes

- 25998c0: Fix devtools charts failing to render retry transitions into compound states. Route repairs preserve the direction and clearance at both ends of each transition, including straight routes that need a detour to reach a state header.

  Keep the devtools platform dependencies on the supported Effect prerelease so fresh installations can start the CLI without missing-module errors.

- Updated dependencies [794a12a]
  - @typeonce/effect-machine@0.37.0

## 0.36.0

### Patch Changes

- Updated dependencies [21fbf58]
  - @typeonce/effect-machine@0.36.0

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

### Patch Changes

- Updated dependencies [e72b7f5]
  - @typeonce/effect-machine@0.35.0

## 0.34.0

### Minor Changes

- c1b0693: Declare transitions as objects using references from `Machine.targets(Root)`. Replace event-local selector chains with `{ target: targets.root.Ready, from: ({ event }) => ({ value: event.value }) }`, and use `update` for retained state data. `initial`, `history`, `none: true`, `guard`, and `reenter` express their respective operations explicitly.

  Register `effects`, `streams`, `timers`, `logic`, and `children` inside `Machine.make`, then invoke them with `{ src, input?, onDone?, onFailure?, onElement?, onSnapshot? }`. Required inputs and reachable outcome handlers are checked from the source types; unused sources do not add service requirements. Pass lazy Effect and Stream values directly, or use a function with one required input and provide an input mapper.

  Declare named `branches` in `make` for conditional outcomes, queued commands, or nested construction. A transition uses `{ branches: "group", resolve }`; its `select` constructors come from the declared destinations. Ordinary transitions stay inline. Full root configuration construction remains available at initialization and history fallback; runtime transitions use explicit destinations and retained owner updates. Devtools, testing, React integrations, and lint rules follow the new declarations.

### Patch Changes

- Updated dependencies [a10e9be]
- Updated dependencies [c1b0693]
  - @typeonce/effect-machine@0.34.0

## 0.33.0

### Patch Changes

- Updated dependencies [3255f24]
  - @typeonce/effect-machine@0.33.0

## 0.32.0

### Minor Changes

- 1160040: Model each machine with one `Machine.state` root, passed to `Machine.make({ root })`. Root `fields` support data-only machines and shared data that survives child transitions. Replace the former top-level state map with a root descriptor, put child handlers under `handle({ states })`, and use `initial` for root values or `initialConfiguration` for a complete startup override. Add direct target construction, non-reentering `self.update`, and guards with ancestor fallback. Construct local event protocols from field records or import existing schemas with the explicit `FromSchemas` constructors.

  Render typed state paths with React `MachineState` and own isolated instances with `createMachineContext(AtomMachine.factory(machine))`. Providers capture startup input without subscribing to state. Replace Atom bridge `.state` reads with `.result` or path selectors; `.snapshot` retains runtime status. Core `MachineRef.state` remains available. Testing runs and probes accept public deferred event inputs and record decoded receipts.

  Encoded snapshots use version 2 and include the root at path `""`; explicitly migrate older persisted snapshots before decoding. Replace removed `Machine.Emit`, `Machine.Emits`, `Machine.EmitOf`, and `Machine.PseudoStateAnnotations` aliases with `EmittedEvent`, `EmittedEvents`, `EmittedEventOf`, and `SchemaLessStateAnnotations`.

### Patch Changes

- 163be91: Align `Machine.can` types with its existing support for public and internal events. Querying an internal event does not make it sendable through `MachineRef.send`. Preserve interruption during snapshot encoding and decoding, validate reused event and emission values, and capture machine definitions independently of caller mutations.

  Make `MachineTest.verify` lazy and compare decoded values without lossy JSON serialization. Serialize concurrent devtools refreshes, stop watcher work with its server scope, and prevent lint rules from matching shadowed machine bindings.

- f0ba15d: Keep charts available for machines that transition between compound states and nested children.

  Hierarchy routes now follow the vertical chart direction with stable source, terminal, label, and initial-marker clearance. This includes multi-branch fan-out and returns to a parent's initial configuration.

  Parent-origin cues now identify transitions from an ancestor into deeply nested descendants. Transitions owned by parallel states, including child-invocation outcomes, use short local corridors instead of long ELK detours across the container.

- Updated dependencies [1160040]
- Updated dependencies [163be91]
  - @typeonce/effect-machine@0.32.0

## 0.31.2

### Patch Changes

- Updated dependencies [65e4722]
  - @typeonce/effect-machine@0.31.2

## 0.31.1

### Patch Changes

- a822392: Make statecharts easier to scan with compact graphical badges for automatic transitions, invocation outcomes, stream updates, snapshots, choices, and branch groups.

  Failure transitions now use a distinct red treatment, while state cards, activity colors, and transition labels use a colorblind-friendly palette with stronger foreground contrast.

  - @typeonce/effect-machine@0.31.1

## 0.31.0

### Patch Changes

- Updated dependencies [9ec7ef4]
  - @typeonce/effect-machine@0.31.0

## 0.30.0

### Patch Changes

- Updated dependencies [d1f921c]
  - @typeonce/effect-machine@0.30.0

## 0.29.0

### Patch Changes

- Updated dependencies [d739ebd]
  - @typeonce/effect-machine@0.29.0

## 0.28.0

### Patch Changes

- e4b0785: Make statecharts denser by flowing states from top to bottom, replacing full initial-entry lanes with compact top-entry markers, and sizing state cards from their visible names and invocations.

  State values now appear as compact JSON-shaped type previews in the state inspector instead of occupying the topology. Transition labels sit directly on clear route segments when space permits, hierarchy-crossing routes avoid compound-state headers, and routes attach to their actual source and target before turning. Horizontally scrolling machine tabs also keep their position when selecting or live-reloading a machine.

  Charts remain available when every deterministic layout has only cosmetic label-to-route crossings. Structural failures such as detached edges, node crossings, and overlapping routes still prevent rendering.

- Updated dependencies [9aab73e]
  - @typeonce/effect-machine@0.28.0

## 0.27.1

### Patch Changes

- d0d17ee: Lay out every transition through one obstacle-aware chart pipeline, including self-transitions, targetless updates, and transitions between compound states and their children.

  Validate node, label, containment, self-loop clearance, and route-clearance invariants before rendering. The visualizer retries deterministic, progressively more spacious layouts and reports a diagnostic error instead of displaying geometry that violates those constraints.

  - @typeonce/effect-machine@0.27.1

## 0.27.0

### Minor Changes

- eba4c2b: Add `effect-machine build` for publishing the project visualizer as a static website.

  The command inspects the selected machines once, validates their documents, and writes relative HTML, CSS, JavaScript, `machines.json`, and build metadata to `--out-dir`. The generated site keeps the interactive statechart and topology walkthrough without a live devtools server or project code at viewing time.

### Patch Changes

- @typeonce/effect-machine@0.27.0

## 0.26.2

### Patch Changes

- fe42ce0: Keep the statechart available for machines that combine nested state updates with cross-hierarchy transitions.

  Self-transitions now use deterministic local routes, and layout retries with relaxed port constraints before reporting a failure.

  - @typeonce/effect-machine@0.26.2

## 0.26.1

### Patch Changes

- @typeonce/effect-machine@0.26.1

## 0.26.0

### Minor Changes

- 4130963: Add `@typeonce/oxlint-plugin-effect-machine` with recommended rules for redundant default resolvers, asynchronous planning callbacks, and one-use intermediate `Machine.make(...)` definitions.

  All three Effect Machine packages now release at the same version.

### Patch Changes

- 5edaf24: Improve the static statechart so initial and reachable states follow a stable left-to-right order, reverse and self-transitions use dedicated routes, and transition labels stay clear of arrowheads and compound boundaries.

  Distinguish automatic transitions with dashed lines and correlate invoke outcomes with muted colors for effect, timer, stream, process, and child-machine activities.

  Stack parallel regions into vertical lanes, separate states with no statically known path from the initial state, and make long or intersecting routes easier to follow with rounded corners, edge casing, and direction cues.

  Add a machine analysis inspector that reports declared public events without handlers and state subtrees without a statically known path from the initial configuration.

- Updated dependencies [4130963]
- Updated dependencies [806d2fd]
  - @typeonce/effect-machine@0.26.0

## 0.25.0

### Minor Changes

- 68152cb: Replace the text-tree topology pane with a statically laid-out statechart. State cards expose value fields and invocations, while routed transition edges and compound regions make the machine topology readable without a draggable canvas. Directional colors distinguish incoming from outgoing relationships, and conditional branches with the same source and target share one topology edge while retaining their full details in the inspector. Machine tabs sit above the full-viewport chart, selection remains visible independently from the on-demand floating inspector, and corner zoom and fit controls provide a whole-machine overview.

  `MachineDocument.State` now retains each state's projected value and output schemas. Consumers of serialized documents must accept `schemaVersion: 3` and the new `valueSchema` and `outputSchema` fields.

  Replace planner-backed browser simulation and `MachineSimulator` with the side-effect-free `MachineWalkthrough` module. A walkthrough derives its initial and active configurations entirely from `MachineDocument`, exposes each documented transition branch as an explicit choice, preserves parallel regions, records shallow and deep history, and retains an immutable timeline with cursor-based time travel. Runtime-resolved targets and first-use history remain visible but unavailable instead of executing callbacks or inventing results.

  The browser now presents public machine and event schemas as read-only contracts and uses transition edges for simulation. Targetless transitions render as clickable self-loops, runtime-resolved targets terminate at disabled dashed placeholders, and state nodes remain read-only. Direct choices advance immediately while ambiguous or unavailable branches appear in a compact anchored picker. The bottom dock is reserved for the time-travel timeline. The browser no longer asks for payload values or evaluates initializers, resolvers, guards, updates, automatic callbacks, or invoke outcomes. Migrate programmatic document exploration from `MachineSimulator.start` and `MachineSimulator.send` to `MachineWalkthrough.start`, `MachineWalkthrough.choices`, and `MachineWalkthrough.take`.

### Patch Changes

- @typeonce/effect-machine@0.25.0

## 0.24.0

### Minor Changes

- eda432c: Add planner-backed simulation sessions to the web visualizer. Machine and event inputs are rendered as fields from their Effect schemas, including type and constraint metadata, nested objects, arrays, unions, enums, literals, booleans, strings, and numbers. Browser constraints provide immediate feedback, while authoritative Effect Schema failures are mapped back to their fields. Each isolated step uses the real Effect Machine planner and shows selected branches, concrete topology changes, raised and emitted events, planned commands, completion, and output as a structured trace.

  Expose `Machine.inputEventSchemas` so inspection tools can describe or construct valid public events without reaching into the opaque event protocol. Planning evaluates synchronous statechart callbacks but does not commit commands or start runtime activities. Schema and planning failures remain visible beside the machine topology.

### Patch Changes

- Updated dependencies [eda432c]
  - @typeonce/effect-machine@0.24.0

## 0.23.0

### Minor Changes

- f90b37d: Add a local interactive text visualizer prototype that renders the public machine inspection data as a collapsible tree.

  Use the text tree to navigate topology, expand nested states, select subtrees, and inspect structured machine details without converting the model into a chart.

- f90b37d: Add `MachineSimulator` and browser controls for side-effect-free, best-effort topology simulation. Direct required transitions advance the active tree; runtime-dependent transitions remain visibly indeterminate instead of executing user code or guessing.
- f90b37d: Add a local `effect-machine` command that discovers exported `.handle(...)` machines, keeps their last valid inspection document across incomplete reloads, and serves the live interactive text visualizer.

  Native file-system events are used by default. Pass `--watch-polling` on platforms where native events are unavailable.

### Patch Changes

- f90b37d: Release `@typeonce/effect-machine` and `@typeonce/effect-machine-devtools` at the same version. Install matching versions so the devtools inspection protocol and machine model remain compatible.
- Updated dependencies [f90b37d]
- Updated dependencies [f90b37d]
  - @typeonce/effect-machine@0.23.0
