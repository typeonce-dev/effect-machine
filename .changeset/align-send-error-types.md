---
"@typeonce/effect-machine": minor
---

Align every caller-awaited `send` and `sendTo` operation with `MachineRef.send` so its error channel matches its runtime behavior.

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
