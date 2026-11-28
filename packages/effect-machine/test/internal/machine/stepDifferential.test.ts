import { assert, describe, it } from "@effect/vitest"
import { Cause, Duration, Effect, Exit, Schema, Stream } from "effect"
import { Machine } from "../../../src/index.js"
import * as ExecutionPlan from "../../../src/internal/machine/executionPlan.js"
import * as Protocol from "../../../src/internal/machine/protocol.js"
import * as Step from "../../../src/internal/machine/step.js"
import { children } from "../../conformance/scenarios/children.js"
import { invocations } from "../../conformance/scenarios/invocations.js"
import { restarts } from "../../conformance/scenarios/restarts.js"
import { timers } from "../../conformance/scenarios/timers.js"
import { transitions } from "../../conformance/scenarios/transitions.js"
import { Fixture } from "../../conformance/support/fixture.js"
import type { Action, Scenario } from "../../conformance/support/scenario.js"
import { type Input, verifyStepStrategies } from "./support/stepDifferential.js"

const self: Machine.MachineTarget<any> = { id: "step", sessionId: "step:test", send: () => Effect.void }

const success = <A, E>(exit: Exit.Exit<A, E>): A => {
  if (Exit.isFailure(exit)) throw new Error(Cause.pretty(exit.cause))
  return exit.value
}

/** The script of a conformance scenario, as inputs of the step functions. */
const inputsOf = (actions: ReadonlyArray<Action>): ReadonlyArray<Input> =>
  actions.map((action): Input => {
    switch (action._tag) {
      case "Send":
        return { _tag: "Send", event: action.event }
      case "End":
        return {
          _tag: "Settle",
          work: { matches: (work) => work.source === action.source, position: action.run },
          exit: action.exit
        }
      case "Element":
        return {
          _tag: "Element",
          work: { matches: (work) => work.source === action.source, position: action.run },
          value: action.value
        }
      case "Advance":
        return { _tag: "Advance", millis: Duration.toMillis(action.duration) }
      case "Restart":
        return { _tag: "Resume" }
      case "Stop":
        return { _tag: "Stop" }
    }
  })

const strategyOf = (machine: Machine.Machine.Any) =>
  ExecutionPlan.selectExecutionPlanForTesting(machine, "auto").strategy

describe("Machine.toStep planner and ownership", () => {
  describe("on the machines and scripts of the conformance scenarios", () => {
    const scenarios: ReadonlyArray<Scenario> = [...transitions, ...invocations, ...timers, ...restarts, ...children]
    for (const scenario of scenarios) {
      it(scenario.name, () => {
        verifyStepStrategies({
          label: scenario.name,
          make: () => {
            const fixture = new Fixture()
            return { machine: scenario.machine(fixture), log: () => fixture.log.slice() }
          },
          input: "input" in scenario ? [scenario.input] : [],
          inputs: inputsOf(scenario.steps.flatMap(({ actions }) => actions))
        })
      })
    }

    it("plans most of them with an indexed kernel", () => {
      const strategies = scenarios.map(({ machine }) => strategyOf(machine(new Fixture())))
      const indexed = strategies.filter((strategy) => strategy !== "generic").length
      assert.ok(indexed >= scenarios.length / 2, `${indexed} of ${scenarios.length} scenarios are indexed`)
      assert.ok(strategies.includes("indexed-flat"))
      assert.ok(strategies.includes("indexed-hierarchical"))
    })
  })

  // A flat counter whose events update in place, raise more updates, and fail
  // after some of them, so a failed owned step must leave its state as it was.
  const Counter = Machine.make({
    root: Machine.state({
      states: {
        Count: { fields: { value: Schema.Number } },
        Done: { type: "final", fields: { value: Schema.Number }, output: Schema.Number }
      }
    }),
    events: Machine.events({
      Increment: {},
      Twice: {},
      Overflow: {},
      Burst: {},
      Same: {},
      Again: {},
      Finish: {}
    })
  }).handle({
    initial: { target: "Count", data: { value: 0 } },
    states: {
      Count: {
        on: {
          Increment: { target: "Count", data: ({ state }) => ({ value: state.value + 1 }) },
          // Two in-place updates of one state, the second from a raised event.
          Twice: {
            target: "Count",
            data: ({ state }) => ({ value: state.value + 1 }),
            commands: (_, enqueue) => enqueue.raise({ _tag: "Increment" })
          },
          // Updates, then raises an event whose transition throws.
          Overflow: {
            target: "Count",
            data: ({ state }) => ({ value: state.value + 10 }),
            commands: (_, enqueue) => enqueue.raise({ _tag: "Burst" })
          },
          Burst: {
            target: "Count",
            data: ({ state }) => {
              if (state.value >= 10) throw new Error("overflow")
              return { value: state.value }
            }
          },
          Same: { stay: true },
          Again: { target: "Count", reenter: true, data: ({ state }) => ({ value: state.value * 2 }) },
          Finish: { target: "Done", data: ({ state }) => ({ value: state.value }) }
        }
      },
      Done: { output: ({ state }) => state.value }
    }
  })

  const send = (event: unknown): Input => ({ _tag: "Send", event })

  it("plans in-place updates, raised updates, reentry and completion alike", () => {
    assert.strictEqual(strategyOf(Counter), "indexed-flat")
    verifyStepStrategies({
      label: "counter",
      make: () => ({ machine: Counter }),
      inputs: [
        send({ _tag: "Increment" }),
        send({ _tag: "Twice" }),
        send({ _tag: "Same" }),
        send({ _tag: "Again" }),
        send({ _tag: "Unknown" }),
        send({ _tag: "Increment" }),
        send({ _tag: "Finish" }),
        send({ _tag: "Increment" })
      ]
    })
  })

  it("fails a step that throws after it updated in place, from the state before it", () => {
    verifyStepStrategies({
      label: "overflow",
      make: () => ({ machine: Counter }),
      inputs: [send({ _tag: "Increment" }), send({ _tag: "Overflow" }), send({ _tag: "Increment" })]
    })
    // The owned step wrote the value of `Count` in place before the raised
    // transition threw: the failed step reports the state it started from.
    // Nothing of the state before is read first, so the failed step builds
    // its snapshot from the storage that the plan wrote.
    const owned = Step.makeOwned(Counter, { self })
    const incremented = success(owned.send(success(owned.start()).state, { _tag: "Increment" }))
    const failed = success(owned.send(incremented.state, { _tag: "Overflow" }))
    const persistent = Step.make(Counter, { self })
    assert.deepStrictEqual(
      failed.snapshot,
      success(persistent.send(success(persistent.start()).state, { _tag: "Increment" })).snapshot
    )
    assert.ok(failed.exit !== undefined && Exit.isFailure(failed.exit))
    assert.match(Cause.pretty(failed.exit.cause), /overflow/)
  })

  // Parallel regions with simultaneous transitions, a raised event, and a
  // region that completes, planned by the hierarchical kernel.
  const Regions = Machine.make({
    root: Machine.state({
      states: {
        Active: {
          type: "parallel",
          states: {
            Left: { states: { Low: {}, High: {} } },
            Right: { states: { Waiting: {}, Finished: { type: "final" } } }
          }
        },
        Complete: { type: "final" }
      }
    }),
    events: Machine.events({ Tick: {}, Both: {}, Close: {}, Finish: {} })
  }).handle({
    initial: { target: "Active" },
    states: {
      Active: {
        on: { Finish: { target: "Complete" } },
        states: {
          Left: {
            initial: { target: "Active.Left.Low" },
            states: {
              Low: {
                on: {
                  Tick: { target: "Active.Left.High" },
                  Both: { target: "Active.Left.High", commands: (_, enqueue) => enqueue.raise({ _tag: "Tick" }) }
                }
              },
              High: { on: { Tick: { target: "Active.Left.Low" } } }
            }
          },
          Right: {
            initial: { target: "Active.Right.Waiting" },
            states: {
              Waiting: {
                on: { Both: { target: "Active.Right.Finished" }, Close: { target: "Active.Right.Finished" } }
              },
              Finished: {}
            }
          }
        }
      },
      Complete: {}
    }
  })

  it("plans simultaneous transitions in parallel regions alike", () => {
    assert.strictEqual(strategyOf(Regions), "indexed-hierarchical")
    verifyStepStrategies({
      label: "regions",
      make: () => ({ machine: Regions }),
      inputs: [send({ _tag: "Tick" }), send({ _tag: "Both" }), send({ _tag: "Tick" }), send({ _tag: "Finish" })]
    })
  })

  // Work of every kind, whose results the script reports.
  const Worker = Machine.make({
    root: Machine.state({
      states: {
        Idle: {},
        Busy: { fields: { count: Schema.Number } },
        Done: { fields: { result: Schema.String } },
        Failed: {}
      }
    }),
    events: Machine.events({ Start: {}, Cancel: {}, Bump: {} }),
    effects: { load: (id: string) => id === "fail" ? Effect.fail("nope") : Effect.succeed(id) },
    streams: { ticks: Stream.make(1, 2, 3) },
    timers: { wait: "1 second" }
  }).handle({
    initial: { target: "Idle" },
    states: {
      Idle: { on: { Start: { target: "Busy", data: { count: 0 } } } },
      Busy: {
        invoke: [
          {
            src: "load",
            input: ({ state }) => String(state.count),
            onDone: { target: "Done", data: ({ output }) => ({ result: output }) },
            onFailure: { target: "Failed" }
          },
          {
            src: "ticks",
            onElement: { target: "Busy", data: ({ state }) => ({ count: state.count + 1 }) },
            onDone: { stay: true }
          },
          { src: "wait", onDone: { target: "Busy", data: ({ state }) => ({ count: state.count + 100 }) } }
        ],
        on: {
          Cancel: { target: "Idle" },
          Bump: { target: "Busy", reenter: true, data: ({ state }) => ({ count: state.count }) }
        }
      },
      Done: { on: { Start: { target: "Busy", data: { count: 0 } } } },
      Failed: {}
    }
  })

  const of = (source: string, position?: number) => ({
    matches: (work: Step.Work) => work.source === source,
    position
  })

  it("plans the results of invoked work alike, including results of work that no longer runs", () => {
    verifyStepStrategies({
      label: "worker",
      make: () => ({ machine: Worker }),
      inputs: [
        send({ _tag: "Start" }),
        { _tag: "Element", work: of("ticks"), value: 1 },
        { _tag: "Advance", millis: 1000 },
        { _tag: "Element", work: of("ticks"), value: 2 },
        send({ _tag: "Bump" }),
        // A result of the run that the reentry stopped changes nothing.
        { _tag: "Element", work: of("ticks", 0), value: 3 },
        { _tag: "Settle", work: of("load", 0), exit: Exit.succeed("stale") },
        { _tag: "Settle", work: of("ticks"), exit: Exit.void },
        { _tag: "Resume" },
        { _tag: "Settle", work: of("load"), exit: Exit.succeed("fresh") },
        send({ _tag: "Start" }),
        { _tag: "Settle", work: of("load"), exit: Exit.fail("nope") },
        { _tag: "Stop" }
      ]
    })
  })

  describe("owned states", () => {
    const counter = () => Step.makeOwned(Counter, { self })

    it("refuses a state reused after it was handed over to a step", () => {
      const step = counter()
      const started = success(step.start())
      const next = success(step.send(started.state, { _tag: "Increment" }))
      assert.throws(() => step.send(started.state, { _tag: "Increment" }), /never reuse an owned state/)
      assert.throws(() => step.stop(started.state), /never reuse an owned state/)
      assert.strictEqual((next.snapshot as any).state.value.value, 1)
    })

    it("gives back a state that a step returns unchanged, or whose event it refuses", () => {
      const step = counter()
      const started = success(step.start())
      assert.ok(Exit.isFailure(step.send(started.state, { _tag: "Unknown" })))
      const next = success(step.send(started.state, { _tag: "Increment" }))
      const done = success(step.send(next.state, { _tag: "Finish" }))
      const stopped = step.stop(done.state)
      assert.strictEqual(stopped.state, done.state)
      assert.strictEqual(step.stop(stopped.state).state, done.state)
    })

    it("moves a state as its step would across every planner and ownership", () => {
      const plansOf = (machine: Machine.Machine.Any) => [
        ExecutionPlan.compileExecutionPlan(machine),
        ExecutionPlan.referenceExecutionPlan(machine)
      ]
      const compareMove = (
        machine: Machine.Machine.Any,
        events: ReadonlyArray<unknown>,
        childless: boolean
      ) => {
        const decoded = (event: unknown) => Protocol.decodeEventSync(machine, event)
        for (const plan of plansOf(machine)) {
          for (const ownership of ["Owned", "Persistent"] as const) {
            const kernel = Step.kernel(machine, ownership, plan)
            const planning = () => new Step.Planning(machine, kernel.plan, self, undefined, undefined)
            let state = success(kernel.start(planning(), [], false)).state
            let stepped = success(kernel.start(planning(), [], false)).state
            for (const event of events) {
              const previousSnapshot = ownership === "Persistent" ? structuredClone(state.snapshot) : undefined
              const result = kernel.move(state, decoded(event))
              const step = kernel.sendDecoded(stepped, decoded(event), false)
              if (!step.planned) {
                assert.strictEqual(result, undefined)
              } else if (result instanceof Step.Step) {
                assert.deepStrictEqual(result.snapshot, step.snapshot)
                assert.deepStrictEqual(result.commands, step.commands)
                assert.deepStrictEqual(result.emitted, step.emitted)
                assert.strictEqual(result.stop.length, step.stop.length)
                assert.strictEqual(result.start.length, step.start.length)
                assert.strictEqual(result.running.length, step.running.length)
                assert.strictEqual(result.exit === undefined, step.exit === undefined)
                if (result.exit !== undefined && step.exit !== undefined) {
                  assert.strictEqual(Exit.isSuccess(result.exit), Exit.isSuccess(step.exit))
                  if (Exit.isSuccess(result.exit) && Exit.isSuccess(step.exit)) {
                    assert.deepStrictEqual(result.exit.value, step.exit.value)
                  }
                }
                if (ownership === "Persistent") {
                  assert.deepStrictEqual(state.snapshot, previousSnapshot)
                }
                state = result.state
              } else {
                // Only childless owned steps return a snapshot directly without allocating a Step.
                assert.strictEqual(ownership, "Owned")
                assert.strictEqual(childless, true)
                assert.strictEqual(step.commands.length, 0)
                assert.strictEqual(step.emitted.length, 0)
                assert.strictEqual(step.exit, undefined)
                assert.deepStrictEqual(result, step.snapshot)
                assert.deepStrictEqual(state.snapshot, step.snapshot)
              }
              stepped = step.state
            }
          }
        }
      }

      // Flat indexed + reference, Owned + Persistent: in-place updates, raised events, no-op, reentry, completion.
      compareMove(
        Counter,
        [{ _tag: "Increment" }, { _tag: "Twice" }, { _tag: "Same" }, { _tag: "Again" }, { _tag: "Finish" }, {
          _tag: "Increment"
        }],
        true
      )
      // Hierarchical parallel + reference, Owned + Persistent: simultaneous transitions, raised events, completion.
      compareMove(Regions, [{ _tag: "Tick" }, { _tag: "Both" }, { _tag: "Tick" }, { _tag: "Finish" }], true)
      // Invoking machine + reference, Owned + Persistent: entering/exiting/reentering invoking states.
      compareMove(Worker, [{ _tag: "Start" }, { _tag: "Bump" }, { _tag: "Cancel" }], false)

      // Handover and throw-rollback invariants on Owned move for both planners.
      const decodedCounter = (event: unknown) => Protocol.decodeEventSync(Counter, event)
      for (const plan of plansOf(Counter)) {
        const kernel = Step.kernel(Counter, "Owned", plan)
        const planning = () => new Step.Planning(Counter, kernel.plan, self, undefined, undefined)
        const state = success(kernel.start(planning(), [], false)).state
        assert.notInstanceOf(kernel.move(state, decodedCounter({ _tag: "Increment" })), Step.Step)
        const finished = kernel.move(state, decodedCounter({ _tag: "Finish" }))
        assert.instanceOf(finished, Step.Step)
        assert.throws(() => kernel.move(state, decodedCounter({ _tag: "Increment" })), /never reuse an owned state/)
        const failing = success(kernel.start(planning(), [], false)).state
        kernel.move(failing, decodedCounter({ _tag: "Increment" }))
        const failed = kernel.move(failing, decodedCounter({ _tag: "Overflow" }))
        assert.instanceOf(failed, Step.Step)
        assert.ok(Exit.isFailure((failed as Step.Step<"Owned">).exit!))
        assert.strictEqual(((failed as Step.Step<"Owned">).snapshot as any).state.value.value, 1)
      }
    })

    it("matches retain: false and rest/fromSnapshot across every planner and ownership", () => {
      for (const machine of [Counter, Regions, Worker]) {
        const plans = [ExecutionPlan.compileExecutionPlan(machine), ExecutionPlan.referenceExecutionPlan(machine)]
        const events = machine === Counter
          ? [{ _tag: "Increment" }, { _tag: "Twice" }, { _tag: "Same" }, { _tag: "Again" }, { _tag: "Finish" }]
          : machine === Regions
          ? [{ _tag: "Tick" }, { _tag: "Both" }, { _tag: "Finish" }]
          : [{ _tag: "Start" }, { _tag: "Bump" }, { _tag: "Cancel" }]
        const decoded = (event: unknown) => Protocol.decodeEventSync(machine, event)
        for (const plan of plans) {
          for (const ownership of ["Owned", "Persistent"] as const) {
            const kernel = Step.kernel(machine, ownership, plan)
            const planning = () => new Step.Planning(machine, kernel.plan, self, undefined, undefined)
            const retainedStart = success(kernel.start(planning(), [], true))
            const unretainedStart = success(kernel.start(planning(), [], false))
            assert.deepStrictEqual(unretainedStart.snapshot, retainedStart.snapshot)
            assert.deepStrictEqual(unretainedStart.entered, retainedStart.entered)
            assert.deepStrictEqual(unretainedStart.exited, retainedStart.exited)
            assert.strictEqual(unretainedStart.start.length, retainedStart.start.length)
            let retainedState = retainedStart.state
            let unretainedState = kernel.rest(unretainedStart.state)
            if (machine !== Worker) {
              unretainedState = kernel.fromSnapshot(planning(), unretainedState.snapshot)
            }
            for (const event of events) {
              const retainedStep = kernel.sendDecoded(retainedState, decoded(event), true)
              const unretainedStep = kernel.sendDecoded(unretainedState, decoded(event), false)
              assert.deepStrictEqual(unretainedStep.snapshot, retainedStep.snapshot)
              assert.deepStrictEqual(unretainedStep.exited, retainedStep.exited)
              assert.deepStrictEqual(unretainedStep.entered, retainedStep.entered)
              assert.deepStrictEqual(unretainedStep.commands, retainedStep.commands)
              assert.deepStrictEqual(unretainedStep.emitted, retainedStep.emitted)
              assert.strictEqual(unretainedStep.planned, retainedStep.planned)
              assert.strictEqual(unretainedStep.stop.length, retainedStep.stop.length)
              assert.strictEqual(unretainedStep.start.length, retainedStep.start.length)
              assert.strictEqual(unretainedStep.exit === undefined, retainedStep.exit === undefined)
              retainedState = retainedStep.state
              unretainedState = kernel.rest(unretainedStep.state)
            }
          }
        }
      }
    })

    it.effect("matches ambient: true and ambient: false across every planner and ownership", () =>
      Effect.gen(function*() {
        const calls: Array<string> = []
        const children: Step.Children = {
          spawn: () => Effect.die("unused"),
          spawnLogic: () => Effect.die("unused"),
          sendTo: (child, event) =>
            Effect.sync(() => {
              calls.push(`sendTo:${typeof child === "string" ? child : child.id}:${JSON.stringify(event)}`)
            }),
          stop: (child) =>
            Effect.sync(() => {
              calls.push(`stop:${typeof child === "string" ? child : child.id}`)
            })
        }
        const WorkerAddr = Machine.childAddress("worker")
        const hostMachine = Machine.make({
          root: Machine.state({ states: { Active: {} } }),
          events: Machine.events({}),
          effects: {
            act: Effect.andThen(Machine.stopChild(WorkerAddr), Effect.succeed("ok"))
          }
        }).handle({
          initial: { target: "Active" },
          states: { Active: { invoke: { src: "act", onDone: { stay: true } } } }
        })
        for (
          const plan of [
            ExecutionPlan.compileExecutionPlan(hostMachine),
            ExecutionPlan.referenceExecutionPlan(hostMachine)
          ]
        ) {
          for (const ownership of ["Owned", "Persistent"] as const) {
            const kernel = Step.kernel(hostMachine, ownership, plan)
            const provided = new Step.Planning(hostMachine, kernel.plan, self, undefined, children, false)
            const ambient = new Step.Planning(hostMachine, kernel.plan, self, undefined, children, true)
            const providedWork = success(kernel.start(provided, [], false)).start[0]!
            const ambientWork = success(kernel.start(ambient, [], false)).start[0]!
            assert.strictEqual(providedWork._tag, "Effect")
            assert.strictEqual(ambientWork._tag, "Effect")
            if (providedWork._tag !== "Effect" || ambientWork._tag !== "Effect") continue
            calls.length = 0
            const providedResult = yield* success(providedWork.effect()) as Effect.Effect<string>
            const providedCalls = calls.slice()
            calls.length = 0
            const ambientResult = yield* Effect.provide(
              success(ambientWork.effect()) as Effect.Effect<string>,
              provided.services
            )
            assert.strictEqual(ambientResult, providedResult)
            assert.deepStrictEqual(calls, providedCalls)
          }
        }
      }))

    it("matches startSnapshot against start for active, final, and failing childless machines", () => {
      const FinalAtStart = Machine.make({
        root: Machine.state({ states: { Done: { type: "final", output: Schema.Number } } }),
        events: Machine.events({})
      }).handle({
        initial: { target: "Done" },
        states: { Done: { output: () => 42 } }
      })
      const boom = new Error("boom")
      const FailingStart = Machine.make({
        root: Machine.state({ states: { Idle: { fields: { count: Schema.Number } } } }),
        events: Machine.events({})
      }).handle({
        initial: {
          target: "Idle",
          data: () => {
            throw boom
          }
        },
        states: { Idle: {} }
      })
      for (const machine of [Counter, Regions, FinalAtStart, FailingStart, Worker]) {
        for (
          const plan of [ExecutionPlan.compileExecutionPlan(machine), ExecutionPlan.referenceExecutionPlan(machine)]
        ) {
          for (const ownership of ["Owned", "Persistent"] as const) {
            const kernel = Step.kernel(machine, ownership, plan)
            if (machine === Worker) {
              assert.strictEqual(kernel.startSnapshot, undefined)
              continue
            }
            if (kernel.startSnapshot === undefined) continue
            const planning = new Step.Planning(machine, kernel.plan, self, undefined, undefined)
            const expected = kernel.start(planning, [], true)
            if (Exit.isFailure(expected)) {
              let thrown: unknown
              try {
                kernel.startSnapshot(planning, [])
              } catch (error) {
                thrown = error
              }
              assert.instanceOf(thrown, Machine.StartupError)
              assert.strictEqual(
                Cause.squash(thrown.cause),
                Cause.squash((Cause.squash(expected.cause) as Machine.StartupError).cause)
              )
            } else {
              const direct = kernel.startSnapshot(planning, [])
              assert.deepStrictEqual(direct.state, expected.value.snapshot)
              const exit = expected.value.exit
              assert.strictEqual(direct.done, exit !== undefined && Exit.isSuccess(exit))
              assert.deepStrictEqual(direct.output, exit !== undefined && Exit.isSuccess(exit) ? exit.value : undefined)
            }
          }
        }
      }
    })

    it("are not the states of the persistent step functions", () => {
      const owned: Step.OwnedMachineStep = counter()
      const persistent: Step.MachineStep = Step.make(Counter, { self })
      const state = success(persistent.start()).state
      // @ts-expect-error A persistent state is not an owned one.
      owned.send(state, { _tag: "Increment" })
      // @ts-expect-error An owned state is not a persistent one.
      persistent.send(success(owned.start()).state, { _tag: "Increment" })
    })
  })
})
