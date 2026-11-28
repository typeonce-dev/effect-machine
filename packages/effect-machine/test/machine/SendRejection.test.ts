import { assert, describe, it } from "@effect/vitest"
import { Cause, Deferred, Effect, Exit, Option, Schema } from "effect"
import { AsyncResult, AtomRegistry } from "effect/reactivity"
import { LocalMachine, Machine } from "../../src/index.js"
import { AtomMachine } from "../../src/unstable/reactivity/index.js"

const CounterEvents = Machine.events({
  Add: { amount: Schema.Number }
})

const makeCounter = (id = "Counter") =>
  Machine.make({
    id,
    root: Machine.state({
      states: {
        Open: { fields: { total: Schema.Number } }
      }
    }),
    events: CounterEvents
  }).handle({
    initial: { target: "Open", data: { total: 0 } },
    states: {
      Open: {
        on: {
          Add: { target: "Open", data: ({ event, state }) => ({ total: state.total + event.amount }) }
        }
      }
    }
  })

const invalidAdd = { _tag: "Add", amount: "bad" } as never

describe("send and sendTo schema rejection semantics", () => {
  it.effect("MachineRef.send rejects refused events and keeps the machine running", () =>
    Effect.gen(function*() {
      const ref = yield* LocalMachine.start(makeCounter())
      const error = yield* Effect.flip(ref.send(invalidAdd))
      assert.instanceOf(error, Machine.MachineSchemaDecodeError)
      assert.strictEqual(error.boundary, "event")
      assert.strictEqual((yield* ref.snapshot).status, "active")

      yield* ref.send({ _tag: "Add", amount: 3 })
      const state = yield* ref.state
      assert.strictEqual(state.state.path === "Open" ? state.state.value.total : -1, 3)
    }).pipe(Effect.scoped))

  it.effect("MachineTarget.send on self, external ref, and parent rejects refused events and keeps receivers running", () =>
    Effect.gen(function*() {
      const other = yield* LocalMachine.start(makeCounter("Other"))
      const results = {
        self: yield* Deferred.make<unknown>(),
        other: yield* Deferred.make<unknown>(),
        parent: yield* Deferred.make<unknown>()
      }

      const ParentEvents = Machine.events({ Notice: { count: Schema.Number } })
      const childMachine = Machine.make({
        id: "Child",
        root: Machine.state({ states: { Active: {} } }),
        events: CounterEvents,
        parent: Machine.parent(ParentEvents),
        effects: {
          badParent: (parent: Machine.MachineTarget<never>) =>
            Effect.flatMap(
              Effect.flip(parent.send({ _tag: "Notice", count: "bad" } as never)),
              (error) => Deferred.succeed(results.parent, error)
            ).pipe(Effect.orDie)
        }
      }).handle({
        initial: { target: "Active" },
        states: {
          Active: {
            invoke: { src: "badParent", input: ({ parent }) => parent, onDone: { stay: true } }
          }
        }
      })
      const Child = Machine.child("child", childMachine)

      const parentMachine = Machine.make({
        id: "Parent",
        root: Machine.state({ states: { Running: { fields: { notices: Schema.Number } } } }),
        events: ParentEvents,
        children: { child: Child },
        effects: {
          badSelf: (self: Machine.MachineTarget<never>) =>
            Effect.flatMap(
              Effect.flip(self.send({ _tag: "Notice", count: "bad" } as never)),
              (error) => Deferred.succeed(results.self, error)
            ).pipe(Effect.orDie),
          badOther: Effect.flatMap(
            Effect.flip(other.send(invalidAdd)),
            (error) => Deferred.succeed(results.other, error)
          ).pipe(Effect.orDie)
        }
      }).handle({
        initial: { target: "Running", data: { notices: 0 } },
        states: {
          Running: {
            on: {
              Notice: { target: "Running", data: ({ event, state }) => ({ notices: state.notices + event.count }) }
            },
            invoke: [
              { src: "child" },
              { src: "badSelf", input: ({ self }) => self, onDone: { stay: true } },
              { src: "badOther", onDone: { stay: true } }
            ]
          }
        }
      })

      const parentRef = yield* LocalMachine.start(parentMachine)
      const [selfErr, otherErr, parentErr] = yield* Effect.all([
        Deferred.await(results.self),
        Deferred.await(results.other),
        Deferred.await(results.parent)
      ])
      assert.instanceOf(selfErr, Machine.MachineSchemaDecodeError)
      assert.instanceOf(otherErr, Machine.MachineSchemaDecodeError)
      assert.instanceOf(parentErr, Machine.MachineSchemaDecodeError)

      // All receivers stayed active and process valid events.
      yield* parentRef.send({ _tag: "Notice", count: 5 })
      yield* other.send({ _tag: "Add", amount: 7 })
      const parentState = yield* parentRef.state
      const otherState = yield* other.state
      assert.strictEqual(parentState.state.path === "Running" ? parentState.state.value.notices : -1, 5)
      assert.strictEqual(otherState.state.path === "Open" ? otherState.state.value.total : -1, 7)
    }).pipe(Effect.scoped))

  it.effect("ChildOwner.sendTo, Machine.sendTo(child), and Machine.sendTo(address) reject refused events", () =>
    Effect.gen(function*() {
      const Child = Machine.child("worker", makeCounter("Worker"))
      const WorkerAddr = Machine.childAddress<Machine.ChildMachine.Event<typeof Child>>("worker")
      const LogicAddr = Machine.childAddress<number>("logic-worker")
      const logicReceived = yield* Deferred.make<number>()
      const errors = yield* Deferred.make<ReadonlyArray<unknown>>()

      const simpleLogic = Machine.logic<number, number>({
        initial: 0,
        run: (context) =>
          Effect.flatMap(context.receive, (value) => Deferred.succeed(logicReceived, value).pipe(Effect.asVoid))
      })

      const ownerMachine = Machine.make({
        id: "Owner",
        root: Machine.state({ states: { Active: {} } }),
        events: Machine.events({}),
        children: { worker: Child },
        effects: {
          probe: (children: Machine.ChildOwner<never>) =>
            Effect.gen(function*() {
              yield* Machine.spawn(simpleLogic, { id: LogicAddr })
              const ownerErr = yield* Effect.flip(children.sendTo(Child, invalidAdd))
              const descriptorErr = yield* Effect.flip(Machine.sendTo(Child, invalidAdd))
              const addressErr = yield* Effect.flip(Machine.sendTo(WorkerAddr, invalidAdd))
              // Logic has no schema, so Machine.sendTo(LogicAddr, ...) delivers cleanly.
              yield* Machine.sendTo(LogicAddr, 42)
              yield* Deferred.succeed(errors, [ownerErr, descriptorErr, addressErr])
            }).pipe(Effect.orDie)
        }
      }).handle({
        initial: { target: "Active" },
        states: {
          Active: {
            invoke: [
              { src: "worker" },
              { src: "probe", input: ({ children }) => children, onDone: { stay: true } }
            ]
          }
        }
      })

      const owner = yield* LocalMachine.start(ownerMachine)
      const [ownerErr, descriptorErr, addressErr] = yield* Deferred.await(errors)
      assert.instanceOf(ownerErr, Machine.MachineSchemaDecodeError)
      assert.instanceOf(descriptorErr, Machine.MachineSchemaDecodeError)
      assert.instanceOf(addressErr, Machine.MachineSchemaDecodeError)
      assert.strictEqual(yield* Deferred.await(logicReceived), 42)

      // Child machine remained active and accepts valid events.
      const childRef = Option.getOrThrow(yield* owner.child(Child))
      assert.strictEqual((yield* childRef.snapshot).status, "active")
      yield* childRef.send({ _tag: "Add", amount: 9 })
      const childState = yield* childRef.state
      assert.strictEqual(childState.state.path === "Open" ? childState.state.value.total : -1, 9)
    }).pipe(Effect.scoped))

  it.effect("Logic.Endpoint.send and Logic.InitialContext.sendTo reject refused events on parent and child machines", () =>
    Effect.gen(function*() {
      const ParentEvents = Machine.events({ Ping: { n: Schema.Number } })
      const Child = Machine.child("child", makeCounter("Child"))
      const results = yield* Deferred.make<ReadonlyArray<unknown>>()

      const probeLogic = Machine.logic<null, never>({
        initial: null,
        run: (context) =>
          Effect.gen(function*() {
            const parent = context.parent!
            const viaEndpoint = yield* Effect.flip(parent.send({ _tag: "Ping", n: "bad" }))
            const viaSendToEndpoint = yield* Effect.flip(context.sendTo(parent, { _tag: "Ping", n: "bad" }))
            yield* Deferred.succeed(results, [viaEndpoint, viaSendToEndpoint])
          }).pipe(Effect.orDie)
      })

      const ProbeAddr = Machine.childAddress("probe-logic")
      const parentMachine = Machine.make({
        id: "Parent",
        root: Machine.state({ states: { Active: { fields: { sum: Schema.Number } } } }),
        events: ParentEvents,
        children: { child: Child },
        logic: { probe: probeLogic }
      }).handle({
        initial: { target: "Active", data: { sum: 0 } },
        states: {
          Active: {
            on: { Ping: { target: "Active", data: ({ event, state }) => ({ sum: state.sum + event.n }) } },
            invoke: [{ src: "child" }, { src: "probe", id: "probe-logic", address: ProbeAddr, onDone: { stay: true } }]
          }
        }
      })

      // Also verify inspected machines via LocalMachine.prepare.
      const prepared = yield* LocalMachine.prepare(parentMachine)
      const ref = yield* prepared.start
      const [viaEndpoint, viaSendToEndpoint] = yield* Deferred.await(results)
      assert.instanceOf(viaEndpoint, Machine.MachineSchemaDecodeError)
      assert.instanceOf(viaSendToEndpoint, Machine.MachineSchemaDecodeError)

      assert.strictEqual((yield* ref.snapshot).status, "active")
      yield* ref.send({ _tag: "Ping", n: 11 })
      const state = yield* ref.state
      assert.strictEqual(state.state.path === "Active" ? state.state.value.sum : -1, 11)
    }).pipe(Effect.scoped))

  it.effect("AtomMachine send atoms (root and child) reject refused events and keep machines running", () =>
    Effect.scoped(Effect.gen(function*() {
      const registry = yield* Effect.acquireRelease(
        Effect.sync(() => AtomRegistry.make()),
        (r) => Effect.sync(() => r.dispose())
      )
      const Child = Machine.child("child", makeCounter("AtomChild"))
      const parentDef = Machine.make({
        id: "AtomParent",
        root: Machine.state({ states: { Open: { fields: { total: Schema.Number } } } }),
        events: CounterEvents,
        children: { child: Child }
      }).handle({
        initial: { target: "Open", data: { total: 0 } },
        states: {
          Open: {
            invoke: { src: "child" },
            on: { Add: { target: "Open", data: ({ event, state }) => ({ total: state.total + event.amount }) } }
          }
        }
      })
      const bridge = AtomMachine.make(parentDef)
      const childBridge = bridge.child(Child)
      const mountAtom = (atom: Parameters<AtomRegistry.AtomRegistry["mount"]>[0]) =>
        Effect.acquireRelease(Effect.sync(() => registry.mount(atom)), (release) => Effect.sync(release))
      yield* mountAtom(bridge.snapshot)
      yield* mountAtom(childBridge.snapshot)
      yield* AtomRegistry.getResult(registry, bridge.ref)

      registry.set(bridge.send, invalidAdd)
      const rootResult = registry.get(bridge.send)
      assert.isTrue(AsyncResult.isFailure(rootResult))
      if (AsyncResult.isFailure(rootResult)) {
        assert.instanceOf(Option.getOrThrow(Cause.findErrorOption(rootResult.cause)), Machine.MachineSchemaDecodeError)
      }

      registry.set(childBridge.send, invalidAdd)
      const childResult = registry.get(childBridge.send)
      assert.isTrue(AsyncResult.isFailure(childResult))
      if (AsyncResult.isFailure(childResult)) {
        assert.instanceOf(Option.getOrThrow(Cause.findErrorOption(childResult.cause)), Machine.MachineSchemaDecodeError)
      }

      // Both root and child stayed active and handle valid events.
      registry.set(bridge.send, { _tag: "Add", amount: 4 })
      registry.set(childBridge.send, { _tag: "Add", amount: 6 })
      const rootSnap = yield* AtomRegistry.getResult(registry, bridge.snapshot)
      assert.strictEqual(
        rootSnap.status === "active" && rootSnap.state.state.path === "Open" ? rootSnap.state.state.value.total : -1,
        4
      )
      const childSnap = Option.getOrThrow(yield* AtomRegistry.getResult(registry, childBridge.snapshot))
      assert.strictEqual(
        childSnap.status === "active" && childSnap.state.state.path === "Open" ? childSnap.state.state.value.total : -1,
        6
      )
    })))

  it.effect("transition commands enqueue.sendTo still fail the receiving machine when an event is refused", () =>
    Effect.gen(function*() {
      const Child = Machine.child("child", makeCounter("CommandChild"))
      const ParentEvents = Machine.events({
        BadSelf: {},
        BadChild: {},
        Good: { n: Schema.Number }
      })

      const machine = Machine.make({
        id: "CommandOwner",
        root: Machine.state({ states: { Active: {} } }),
        events: ParentEvents,
        children: { child: Child }
      }).handle({
        initial: { target: "Active" },
        states: {
          Active: {
            invoke: { src: "child" },
            on: {
              BadSelf: {
                stay: true,
                commands: ({ self }, enqueue) => enqueue.sendTo(self, { _tag: "Good", n: "bad" } as never)
              },
              BadChild: {
                stay: true,
                commands: (_, enqueue) => enqueue.sendTo(Child, invalidAdd)
              },
              Good: { stay: true }
            }
          }
        }
      })

      // Self command fails the owner when planned.
      const selfOwner = yield* LocalMachine.start(machine)
      yield* selfOwner.send({ _tag: "BadSelf" })
      const selfExit = yield* Effect.exit(selfOwner.join)
      assert.isTrue(Exit.isFailure(selfExit))
      const selfSnap = yield* selfOwner.snapshot
      assert.strictEqual(selfSnap.status, "failed")

      // Child command fails the child when planned.
      const childOwner = yield* LocalMachine.start(machine)
      const childRef = Option.getOrThrow(yield* childOwner.child(Child))
      yield* childOwner.send({ _tag: "BadChild" })
      const childExit = yield* Effect.exit(childRef.join)
      assert.isTrue(Exit.isFailure(childExit))
      const childSnap = yield* childRef.snapshot
      assert.strictEqual(childSnap.status, "failed")
    }).pipe(Effect.scoped))
})
