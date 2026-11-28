/** Shared local process contracts, ownership, and observation. */
import * as Cause from "effect/Cause"
import * as Channel from "effect/Channel"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Option from "effect/Option"
import * as PubSub from "effect/PubSub"
import * as Scope from "effect/Scope"
import * as Stream from "effect/Stream"
import type * as Take from "effect/Take"
import type { Inspection, Prepared as PublicPrepared } from "../../LocalMachine.js"
import type {
  MachineRef as PublicMachineRef,
  RuntimeOutcome as PublicRuntimeOutcome,
  RuntimeSnapshot as PublicRuntimeSnapshot
} from "../../Machine.js"
import type { ChildMachine, Machine as MachineDefinition, MachineTarget } from "../../Machine.js"
import { ChildMachineRuntime, MachineRuntime } from "./capability.js"
import { isChildMachine } from "./child.js"
import {
  type ChildDescriptor,
  type ChildEntry,
  type ChildKey,
  type ChildObserver,
  type ChildRegistry,
  type ChildSelector,
  isReservedChildId,
  matchesChild,
  offerChildObservation,
  registerChild,
  selectRegistryChild,
  takeChildObservations,
  unregisterChild
} from "./childRegistry.js"
import { ChildAlreadyExistsError, MachineSchemaDecodeError, StoppedError } from "./errors.js"
import * as InspectionRuntime from "./inspectionRuntime.js"

/** @internal */
export const activeSnapshotObserver: unique symbol = Symbol.for("effect/Machine/activeSnapshotObserver")

/**
 * Synchronous snapshot observation offered by local process references.
 *
 * The observer runs whenever the reference's snapshot changes, before the
 * operation that changed it returns, and reads the latest value from
 * `snapshot`. Unlike `changes`, it never coalesces or defers notification, so
 * synchronous stores can mirror a local machine within the caller's turn.
 * References without this capability, such as remote ones, are observed
 * through `changes`.
 *
 * @internal
 */
export const snapshotObserver: unique symbol = Symbol.for("effect/Machine/snapshotObserver")

/** @internal */
export interface SnapshotObservable {
  readonly [snapshotObserver]: (observer: () => void) => () => void
}

/** @internal */
export const isSnapshotObservable = (value: unknown): value is SnapshotObservable =>
  typeof value === "object" && value !== null && snapshotObserver in value

/**
 * Delivery for transition commands and internal work reports inside one
 * runtime. A caller-awaited `send` or `sendTo` rejects an event that the
 * schema of the machine refuses; a delivery has no waiting caller, so the
 * receiving machine fails with that error when the event is planned.
 *
 * @internal
 */
export const deliverEvent: unique symbol = Symbol.for("effect/Machine/deliverEvent")

/** @internal */
export const deliverFromProcess: unique symbol = Symbol.for("effect/Machine/deliverFromProcess")

/** @internal */
export interface Deliverable {
  readonly [deliverEvent]: (
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ) => Effect.Effect<void, StoppedError>
}

/**
 * The event of a delivery that the schema of the machine refused, or whose
 * decoding threw. Planning it fails the machine with `error`.
 *
 * @internal
 */
export class RefusedEvent {
  constructor(readonly error: unknown) {}
}

/**
 * What running work reports to the machine that owns it, as a message of the
 * machine's mailbox, so its step takes the report in the machine's own turn:
 * `Settle` ends the work with the `Exit` in `value`, `Element` delivers an
 * element of a stream, and `Report` a snapshot of a child. It is never decoded.
 * `sent` is the event that inspection reports for it.
 *
 * @internal
 */
export class WorkMessage {
  constructor(
    readonly _tag: "Settle" | "Element" | "Report",
    readonly work: unknown,
    readonly value: unknown,
    readonly sent: unknown
  ) {}
}

/** The event that inspection reports for a message: what a report of work stands for, or the event. */
export const sentOf = (event: unknown): unknown => event instanceof WorkMessage ? event.sent : event

/**
 * Decodes an event that enters a mailbox. An invocation event is the host's
 * own and is not decoded.
 *
 * @internal
 */
export type EventDecoder = (event: unknown) => unknown

/**
 * Decodes an event that a public `send` offers: a refused event is rejected
 * with its `MachineSchemaDecodeError`, and any other throw is a defect of the
 * machine, which fails when it plans the returned `RefusedEvent`.
 *
 * @internal
 */
export const decodeSent = (
  decode: EventDecoder | undefined,
  event: unknown
): { readonly _tag: "Decoded"; readonly event: unknown } | {
  readonly _tag: "Rejected"
  readonly error: MachineSchemaDecodeError
} => {
  if (decode === undefined) return { _tag: "Decoded", event }
  try {
    return { _tag: "Decoded", event: decode(event) }
  } catch (error) {
    return error instanceof MachineSchemaDecodeError
      ? { _tag: "Rejected", error }
      : { _tag: "Decoded", event: new RefusedEvent(error) }
  }
}

/**
 * Decodes an event that a delivery offers. A refused event becomes a
 * `RefusedEvent`, so the machine fails when it plans it.
 *
 * @internal
 */
export const decodeDelivered = (decode: EventDecoder | undefined, event: unknown): unknown => {
  if (decode === undefined || event instanceof WorkMessage) return event
  try {
    return decode(event)
  } catch (error) {
    return new RefusedEvent(error)
  }
}

/** @internal */
export const acknowledgedSend: unique symbol = Symbol.for("effect/Machine/acknowledgedSend")

/** @internal */
export interface AcknowledgedDelivery<State> {
  readonly before: State
  readonly plan: unknown
  readonly after: State
}

export const AcknowledgedMessageTypeId: unique symbol = Symbol("effect/Machine/AcknowledgedMessage")

/** @internal */
export interface AcknowledgedMessage<Event> {
  readonly [AcknowledgedMessageTypeId]: true
  readonly event: Event
  readonly deferred?: Deferred.Deferred<AcknowledgedDelivery<unknown>, unknown>
  readonly inspection?: InspectedDelivery
}

/** @internal */
export type ProcessMessage<Event> = Event | AcknowledgedMessage<Event>

/** @internal */
export const isAcknowledgedMessage = <Event>(
  message: ProcessMessage<Event>
): message is AcknowledgedMessage<Event> =>
  typeof message === "object" && message !== null && AcknowledgedMessageTypeId in message

/** @internal */
export const messageEvent = <Event>(message: ProcessMessage<Event>): Event =>
  isAcknowledgedMessage(message) ? message.event : message

export const succeedAcknowledgedMessage = <State>(
  message: ProcessMessage<unknown> | undefined,
  delivery: AcknowledgedDelivery<State>
): void => {
  if (message !== undefined && isAcknowledgedMessage(message)) {
    if (message.deferred !== undefined) {
      Deferred.doneUnsafe(message.deferred, Effect.succeed(delivery as AcknowledgedDelivery<unknown>))
    }
    message.inspection?.complete(delivery)
  }
}

export const failAcknowledgedMessage = (
  message: ProcessMessage<unknown> | undefined,
  cause: Cause.Cause<unknown>
): void => {
  if (message !== undefined && isAcknowledgedMessage(message)) {
    if (message.deferred !== undefined) Deferred.doneUnsafe(message.deferred, Effect.failCause(cause))
  }
}

export const stopAcknowledgedMessage = (message: ProcessMessage<unknown> | undefined): void => {
  if (message !== undefined && isAcknowledgedMessage(message)) {
    if (message.deferred !== undefined) Deferred.doneUnsafe(message.deferred, Effect.fail(new StoppedError()))
  }
}

interface InspectedDelivery {
  readonly deliveryId: number
  readonly macrostepId: number
  readonly source: Inspection.Subject | undefined
  readonly event: unknown
  readonly causedBy: Inspection.Causation | undefined
  readonly complete: (delivery: AcknowledgedDelivery<unknown>) => void
}

export type InspectedOffer<Event> = (
  event: Event,
  source: Inspection.Subject | undefined,
  causedBy: Inspection.Causation | undefined,
  deferred?: Deferred.Deferred<AcknowledgedDelivery<unknown>, unknown>
) => Effect.Effect<void, StoppedError>

export type RuntimeSnapshot<State, Error = never, Output = never> = PublicRuntimeSnapshot<State, Error, Output>

export interface VersionedSnapshot<State, Error, Output> {
  readonly revision: number
  readonly snapshot: RuntimeSnapshot<State, Error, Output>
  readonly terminalizing: boolean
  readonly changes: PubSub.PubSub<Take.Take<VersionedSnapshot<State, Error, Output>>> | undefined
  /** Compiled drains retain one non-empty publication chunk until their next Effect boundary. */
  pendingChanges?: VersionedSnapshotBatch<State, Error, Output> | undefined
}

type VersionedSnapshotBatch<State, Error, Output> = [
  VersionedSnapshot<State, Error, Output>,
  ...Array<VersionedSnapshot<State, Error, Output>>
]

export type RuntimeOutcome<State, Error = never, Output = never> = PublicRuntimeOutcome<State, Error, Output>

export interface MachineRef<out State, in Event, out Error = never, out Output = never, out Emitted = never>
  extends Omit<PublicMachineRef<State, Event, Error, Output, Emitted>, "child" | "childChanges">
{
  /** @internal */
  readonly inspectionSubject?: Inspection.Subject
  /** @internal */
  readonly sendInspected?: ProcessEndpoint<Event>["sendInspected"]
  /** @internal */
  readonly [deliverEvent]?: Deliverable[typeof deliverEvent]
  readonly [acknowledgedSend]?: (
    event: Event
  ) => Effect.Effect<AcknowledgedDelivery<State>, Error | StoppedError | MachineSchemaDecodeError>
  readonly child: (child: any) => Effect.Effect<Option.Option<any>>
  readonly childChanges: (child: any) => Stream.Stream<Option.Option<any>>
}

export interface PreparedProcess<
  out State,
  in Event,
  out Error,
  out Output,
  out Emitted,
  out StartError,
  StartRequirements
> extends Omit<PublicPrepared<State, Event, Error, Output, Emitted, StartError, StartRequirements>, "start"> {
  readonly start: Effect.Effect<MachineRef<State, Event, Error, Output, Emitted>, StartError, StartRequirements>
}

export interface ProcessEndpoint<in Event> {
  readonly id: string
  readonly sessionId: string
  readonly inspectionSubject?: Inspection.Subject | undefined
  readonly stop: Effect.Effect<void>
  readonly send: (event: Event) => Effect.Effect<void, StoppedError | MachineSchemaDecodeError>
  readonly sendInspected?: (
    event: Event,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ) => Effect.Effect<void, StoppedError | MachineSchemaDecodeError>
  readonly [deliverEvent]?: Deliverable[typeof deliverEvent]
  readonly [deliverFromProcess]?: (
    target: MachineTarget<unknown> | ChildSelector,
    event: unknown
  ) => Effect.Effect<void, StoppedError | MachineSchemaDecodeError>
  readonly [acknowledgedSend]?:
    | ((event: Event) => Effect.Effect<AcknowledgedDelivery<unknown>, unknown | StoppedError>)
    | undefined
}

export const isMachineTarget = (value: unknown): value is MachineTarget<unknown> =>
  typeof value === "object" && value !== null && "send" in value && typeof value.send === "function"

/** Sends to a target for a waiting caller: a refused event is rejected and the target keeps running. */
export const sendMachineTarget = (
  target: MachineTarget<unknown>,
  event: unknown,
  source: Inspection.Subject | undefined,
  causedBy: Inspection.Causation | undefined
): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> =>
  "inspectionSubject" in target && "sendInspected" in target && typeof target.sendInspected === "function"
    ? target.sendInspected(event, source, causedBy)
    : target.send(event)

/** Delivers a transition command to a target without caller-side schema rejection. */
export const deliverMachineTarget = (
  target: MachineTarget<unknown>,
  event: unknown,
  source: Inspection.Subject | undefined,
  causedBy: Inspection.Causation | undefined
): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> =>
  deliverEvent in target
    ? (target as unknown as Deliverable)[deliverEvent](event, source, causedBy)
    : sendMachineTarget(target, event, source, causedBy)

/** Sends to an endpoint for a waiting caller. */
export const sendEndpoint = (
  endpoint: ProcessEndpoint<unknown>,
  event: unknown,
  source: Inspection.Subject | undefined,
  causedBy: Inspection.Causation | undefined
): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> =>
  endpoint.sendInspected === undefined ? endpoint.send(event) : endpoint.sendInspected(event, source, causedBy)

/** Delivers an internal message or transition command to an endpoint of this runtime. */
export const deliverToEndpoint = (
  endpoint: ProcessEndpoint<unknown>,
  event: unknown,
  source: Inspection.Subject | undefined,
  causedBy: Inspection.Causation | undefined
): Effect.Effect<void, StoppedError> =>
  endpoint[deliverEvent] !== undefined
    ? endpoint[deliverEvent](event, source, causedBy)
    : sendEndpoint(endpoint, event, source, causedBy) as Effect.Effect<void, StoppedError>

/**
 * Delivers a transition command to a child started by this runtime: a machine
 * takes the delivery and fails when planning a refused event, and other logic
 * decodes nothing.
 */
const deliverToChild = (
  ref: MachineRef<any, any, any, any>,
  event: unknown,
  source: Inspection.Subject | undefined,
  causedBy: Inspection.Causation | undefined
): Effect.Effect<void, StoppedError> =>
  ref[deliverEvent] === undefined
    ? sendMachineTarget(ref, event, source, causedBy) as Effect.Effect<void, StoppedError>
    : ref[deliverEvent](event, source, causedBy)

/** Delivers a transition command from a running local process to a target or child. */
export const deliverFromScope = (
  scope: ProcessInitialContext<unknown>,
  target: MachineTarget<unknown> | ChildSelector,
  event: unknown
): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> =>
  scope.self[deliverFromProcess] !== undefined
    ? scope.self[deliverFromProcess](target, event)
    : isMachineTarget(target)
    ? deliverMachineTarget(target, event, scope.self.inspectionSubject, undefined)
    : scope.sendTo(target, event)

export interface ProcessInitialContext<Event> {
  readonly self: ProcessEndpoint<Event>
  readonly parent: ProcessEndpoint<unknown> | undefined
  readonly spawn: ProcessSpawn<Event>
  readonly emit: (event: unknown) => Effect.Effect<void>
  readonly sendTo: {
    <TargetEvent>(
      target: ProcessEndpoint<TargetEvent>,
      event: TargetEvent
    ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError>
    <TargetEvent>(
      target: MachineTarget<TargetEvent>,
      event: TargetEvent
    ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError>
    (child: ChildSelector, event: unknown): Effect.Effect<void, StoppedError | MachineSchemaDecodeError>
  }
  readonly stopChild: (child: ChildSelector) => Effect.Effect<void>
  /** @internal */
  readonly failCause: (cause: Cause.Cause<unknown>) => Effect.Effect<void>
  /** @internal */
  readonly inspectInitial: (
    initialEntryPaths: ReadonlyArray<string>,
    microsteps?: ReadonlyArray<unknown>
  ) => void
}

export interface ProcessRunContext<State, Event> extends ProcessInitialContext<Event> {
  readonly receive: Effect.Effect<Event>
  /** @internal */
  readonly poll?: Effect.Effect<Option.Option<Event>>
  /** @internal */
  readonly receiveMessage?: Effect.Effect<ProcessMessage<Event>>
  /** @internal */
  readonly pollMessage?: Effect.Effect<Option.Option<ProcessMessage<Event>>>
  /** @internal */
  readonly completeMessage?: (delivery: AcknowledgedDelivery<State>) => void
  readonly state: Effect.Effect<State>
  readonly setState: (state: State) => Effect.Effect<void>
  readonly updateState: <E, R>(
    f: (state: State) => Effect.Effect<State, E, R>
  ) => Effect.Effect<void, E, R>
}

/**
 * Owner-local execution context for compiled statecharts.
 *
 * Unlike `ProcessRunContext`, synchronous mailbox and state operations do not
 * introduce an Effect boundary. The compiled drain still returns an Effect so
 * machine commands, invokes, observation callbacks, interruption, and the Effect
 * scheduler remain explicit at their actual boundaries.
 *
 * @internal
 */
export interface CompiledProcessContext<State, Event> {
  readonly scope: ProcessInitialContext<Event>
  readonly ownedChildren: OwnedChildRuntime
  readonly poll: () => Option.Option<Event>
  readonly pollMessage: () => Option.Option<ProcessMessage<Event>>
  /** Marks a message delivered without the mailbox as the one in flight, and reports whether it is acknowledged. */
  readonly beginMessage: (message: ProcessMessage<Event>) => boolean
  readonly state: () => State
  readonly completeMessage: (delivery: AcknowledgedDelivery<State>) => void
  readonly commit: (state: State) => Effect.Effect<void> | undefined
  /**
   * Publishes the current synchronous segment before continuing with work that
   * may suspend, run user effects, or make the committed state observable.
   */
  readonly runAfterChanges: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
  executionState: unknown
}

export type CompiledProcessInitial<State, Output> =
  | { readonly state: State; readonly done: false; readonly output: undefined }
  | { readonly state: State; readonly done: true; readonly output: Output }
  | {
    readonly state: State
    readonly done: boolean
    readonly output: Output | undefined
    readonly executionState: unknown
  }

type CompiledProcessDrain<State, Event, Error, Requirements, Output> =
  | {
    readonly _tag: "Process"
    readonly run: (
      context: ProcessRunContext<State, Event>
    ) => Effect.Effect<Option.Option<Output>, Error, Requirements>
  }
  | OwnedCompiledProcessDrain<State, Event, Error, Requirements, Output>

/**
 * A compiled drain that owns its planning loop.
 *
 * `runSync`, when present, drains in the caller without an Effect, starting
 * with a message the idle runtime delivered directly instead of queueing: it
 * commits messages whose transitions need no effectful work and returns the
 * drain continuing from the first message that does, equivalent to `run` from
 * that message, or `undefined` once the mailbox is empty.
 *
 * @internal
 */
export interface OwnedCompiledProcessDrain<State, Event, Error, Requirements, Output> {
  readonly _tag: "Owned"
  readonly run: (
    context: CompiledProcessContext<State, Event>
  ) => Effect.Effect<Option.Option<Output>, Error, Requirements>
  readonly runSync?: (
    context: CompiledProcessContext<State, Event>,
    message: ProcessMessage<Event>
  ) => Effect.Effect<Option.Option<Output>, Error, Requirements> | undefined
}

/**
 * The complete capability descriptor consumed by the compact process runtime.
 * Generic process logic omits this field entirely.
 *
 * @internal
 */
export interface CompiledProcessExecution<
  State,
  Event,
  Error,
  Requirements,
  Output,
  InitialError
> {
  readonly _tag: "Compiled"
  readonly childless: boolean
  /**
   * Decodes a public event as it enters the mailbox, so the drain plans it
   * without decoding it again. An invocation event passes unchanged. Without
   * it, the process takes events as they are.
   */
  readonly decodeEvent?: EventDecoder
  readonly initial?: (
    scope: ProcessInitialContext<Event>
  ) => Effect.Effect<CompiledProcessInitial<State, Output>, InitialError, Requirements>
  readonly initialSync?: (
    scope: ProcessInitialContext<Event>
  ) => CompiledProcessInitial<State, Output>
  readonly drain: CompiledProcessDrain<State, Event, Error, Requirements, Output>
}

type ProcessExecution<State, Event, Error, Requirements, Output, InitialError> =
  | {
    readonly _tag: "Childless"
  }
  | CompiledProcessExecution<State, Event, Error, Requirements, Output, InitialError>

export const executionIsChildless = (
  execution: ProcessExecution<any, any, any, any, any, any> | undefined
): boolean => execution?._tag === "Childless" || execution?.childless === true

export interface CompactProcessMailbox<Event> {
  items: Array<ProcessMessage<Event>> | undefined
  index: number
  closed: boolean
}

export const offerCompactMailbox = <Event>(
  mailbox: CompactProcessMailbox<Event>,
  event: ProcessMessage<Event>
): void => {
  const items = mailbox.items ?? []
  mailbox.items = items
  items.push(event)
}

export const pollCompactMailbox = <Event>(
  mailbox: CompactProcessMailbox<Event>
): Option.Option<ProcessMessage<Event>> => {
  if (mailbox.items === undefined) {
    return Option.none()
  }
  const event = mailbox.items[mailbox.index]!
  mailbox.index += 1
  if (mailbox.index === mailbox.items.length) {
    mailbox.items = undefined
    mailbox.index = 0
  }
  return Option.some(event)
}

export const closeCompactMailbox = (mailbox: CompactProcessMailbox<unknown>): void => {
  if (mailbox.items !== undefined) {
    for (let index = mailbox.index; index < mailbox.items.length; index += 1) {
      stopAcknowledgedMessage(mailbox.items[index])
    }
  }
  mailbox.closed = true
  mailbox.items = undefined
  mailbox.index = 0
}

/**
 * Mailbox for general process logic. An offer resumes a suspended receiver in
 * the sender's turn, so a process waiting for its next message handles it
 * before the send returns unless that handling suspends.
 */
export interface ProcessMailbox<Event> extends CompactProcessMailbox<Event> {
  readonly receivers: Set<(effect: Effect.Effect<void>) => void>
}

export const makeProcessMailbox = <Event>(): ProcessMailbox<Event> => ({
  items: undefined,
  index: 0,
  closed: false,
  receivers: new Set()
})

/**
 * Enqueues a message, runs `onAccepted`, and then resumes waiting receivers.
 * Returns `false` without enqueueing when the mailbox is closed.
 */
export const offerProcessMailbox = <Event>(
  mailbox: ProcessMailbox<Event>,
  message: ProcessMessage<Event>,
  onAccepted?: () => void
): boolean => {
  if (mailbox.closed) {
    return false
  }
  offerCompactMailbox(mailbox, message)
  onAccepted?.()
  while (mailbox.items !== undefined && mailbox.receivers.size > 0) {
    const receiver = mailbox.receivers.values().next().value!
    mailbox.receivers.delete(receiver)
    receiver(Effect.void)
  }
  return true
}

export const receiveProcessMailbox = <Event>(
  mailbox: ProcessMailbox<Event>
): Effect.Effect<ProcessMessage<Event>> =>
  Effect.suspend(() => {
    const message = pollCompactMailbox(mailbox)
    if (Option.isSome(message)) {
      return Effect.succeed(message.value)
    }
    if (mailbox.closed) {
      return Effect.interrupt
    }
    return Effect.callback<void>((resume) => {
      mailbox.receivers.add(resume)
      return Effect.sync(() => {
        mailbox.receivers.delete(resume)
      })
    }).pipe(Effect.andThen(receiveProcessMailbox(mailbox)))
  })

export const closeProcessMailbox = (mailbox: ProcessMailbox<unknown>): void => {
  closeCompactMailbox(mailbox)
  const receivers = Array.from(mailbox.receivers)
  mailbox.receivers.clear()
  for (const receiver of receivers) {
    receiver(Effect.interrupt)
  }
}

export interface ProcessLogic<
  State,
  Event,
  out Error = never,
  out Requirements = never,
  out Output = never,
  out InitialError = never
> {
  /** @internal */
  readonly execution?: ProcessExecution<State, Event, Error, Requirements, Output, InitialError>
  /** @internal */
  readonly inspection?: {
    readonly kind: Inspection.Subject["kind"]
    readonly definition?: MachineDefinition.Any
  }
  initial(scope: ProcessInitialContext<Event>): Effect.Effect<State, InitialError, Requirements>
  run(context: ProcessRunContext<State, Event>): Effect.Effect<Output, Error, Requirements>
}

interface ProcessSpawn<OwnerEvent = unknown> {
  <const Child extends ChildMachine.Any>(
    child: Child & ChildMachine.Executable<Child> & ChildMachine.ParentCompatibility<Child, OwnerEvent>,
    ...options: ChildMachine.SpawnArgs<Child>
  ): Effect.Effect<
    ChildMachine.Ref<Child>,
    ChildAlreadyExistsError | ChildMachine.StartError<Child>,
    ChildMachine.StartRequirements<Child>
  >
  <ChildState, ChildEvent, ChildError, ChildRequirements, ChildOutput, ChildInitialError = never>(
    logic: ProcessLogic<ChildState, ChildEvent, ChildError, ChildRequirements, ChildOutput, ChildInitialError>
  ): Effect.Effect<
    MachineRef<ChildState, ChildEvent, ChildError, ChildOutput>,
    ChildInitialError,
    Exclude<ChildRequirements, Scope.Scope>
  >
  <ChildState, ChildEvent, ChildError, ChildRequirements, ChildOutput, ChildInitialError = never>(
    logic: ProcessLogic<ChildState, ChildEvent, ChildError, ChildRequirements, ChildOutput, ChildInitialError>,
    options: {
      readonly id: string
      readonly descriptor?: ChildDescriptor
      readonly onOutcome?: (
        outcome: RuntimeOutcome<ChildState, ChildError, ChildOutput>
      ) => Effect.Effect<void>
      readonly [activeSnapshotObserver]?: (
        snapshot: Extract<RuntimeSnapshot<ChildState, ChildError, ChildOutput>, { readonly status: "active" }>
      ) => Effect.Effect<void>
    }
  ): Effect.Effect<
    MachineRef<ChildState, ChildEvent, ChildError, ChildOutput>,
    ChildAlreadyExistsError | ChildInitialError,
    Exclude<ChildRequirements, Scope.Scope>
  >
}

export const provideMachineRuntime = <A, E, R, Event>(
  effect: Effect.Effect<A, E, R>,
  scope: ProcessInitialContext<Event>
): Effect.Effect<A, E, Exclude<R, MachineRuntime | ChildMachineRuntime>> =>
  // One update of the context for both, as each process starts with them.
  Effect.updateContext(
    effect,
    (context: Context.Context<Exclude<R, MachineRuntime | ChildMachineRuntime>>) =>
      Context.add(Context.add(context, MachineRuntime, scope), ChildMachineRuntime, scope) as Context.Context<R>
  )

export const notifyActiveSnapshot = <State, Error, Output>(
  onSnapshot: (
    snapshot: Extract<RuntimeSnapshot<State, Error, Output>, { readonly status: "active" }>
  ) => Effect.Effect<void>,
  snapshot: Extract<RuntimeSnapshot<State, Error, Output>, { readonly status: "active" }>
): Effect.Effect<void> =>
  Effect.suspend(() => onSnapshot(snapshot)).pipe(
    Effect.exit,
    Effect.asVoid
  )

/** Builds the process logic that runs a child machine with the given input. */
export type MakeChildLogic = (
  machine: MachineDefinition.Any,
  input: unknown
) => ProcessLogic<any, any, any, any, any, any>

export interface ProcessRuntime {
  readonly start: StartProcess
  readonly startCompiledSync: (
    logic: ProcessLogic<any, any, any, any, any, any>,
    options: StartInternalOptions,
    services: Context.Context<any>,
    sessionId: string
  ) => Effect.Effect<MachineRef<any, any, any, any>, any, any>
  readonly makeChildLogic: MakeChildLogic
  readonly nextSessionId: Effect.Effect<string>
  readonly nextSessionIdSync: () => string
  inspection?: InspectionRuntime.Runtime
}

export const makeProcessRuntime = (
  start: StartProcess,
  startCompiledSync: ProcessRuntime["startCompiledSync"],
  makeChildLogic: MakeChildLogic
): Effect.Effect<ProcessRuntime> => {
  // Strategy hooks belong to the shared prototype. Each root owns only its
  // session counter and optional inspection runtime, independent of other roots.
  class Runtime implements ProcessRuntime {
    declare inspection?: InspectionRuntime.Runtime
    private sessionIdCounter = 0
    private _nextSessionId: Effect.Effect<string> | undefined = undefined

    nextSessionIdSync(): string {
      return `machine:${this.sessionIdCounter++}`
    }

    get nextSessionId(): Effect.Effect<string> {
      return this._nextSessionId ??= Effect.sync(() => this.nextSessionIdSync())
    }

    get start(): StartProcess {
      return start
    }

    get startCompiledSync(): ProcessRuntime["startCompiledSync"] {
      return startCompiledSync
    }

    get makeChildLogic(): MakeChildLogic {
      return makeChildLogic
    }
  }
  return Effect.sync(() => new Runtime())
}

export const inspectionSubject = (
  logic: ProcessLogic<any, any, any, any, any, any>,
  id: string,
  sessionId: string
): Inspection.Subject => ({
  id,
  sessionId,
  kind: logic.inspection?.kind ?? "Logic"
})

export const messageCausation = (
  message: ProcessMessage<unknown> | undefined,
  initializing: boolean
): Inspection.Causation | undefined =>
  initializing
    ? { _tag: "Initialization" }
    : message !== undefined && isAcknowledgedMessage(message) && message.inspection !== undefined
    ? { _tag: "Macrostep", macrostepId: message.inspection.macrostepId }
    : undefined

export const makeInspectedMessage = <Event>(
  inspection: InspectionRuntime.Runtime,
  subject: Inspection.Subject,
  event: Event,
  source: Inspection.Subject | undefined,
  causedBy: Inspection.Causation | undefined,
  deferred?: Deferred.Deferred<AcknowledgedDelivery<unknown>, unknown>,
  sent: unknown = event
): AcknowledgedMessage<Event> => {
  const deliveryId = inspection.nextDeliveryId()
  const macrostepId = inspection.nextMacrostepId()
  // Inspection reports the event as it was sent, before decoding.
  const inspected: InspectedDelivery = {
    deliveryId,
    macrostepId,
    source,
    event: sent,
    causedBy,
    complete: (delivery) => {
      const microsteps = InspectionRuntime.microsteps(delivery.plan)
      inspection.publishUnsafe({
        _tag: "EventProcessed",
        subject,
        macrostepId,
        deliveryId,
        source,
        event: sent,
        before: { status: "active", state: delivery.before },
        after: { status: "active", state: delivery.after },
        handled: microsteps.some((microstep) => microstep.transitions.length > 0),
        configurationChanged: microsteps.some((microstep) => microstep.changed),
        microsteps
      })
    }
  }
  return {
    [AcknowledgedMessageTypeId]: true,
    event,
    ...(deferred === undefined ? undefined : { deferred }),
    inspection: inspected
  }
}

export const publishInspectedSent = (
  inspection: InspectionRuntime.Runtime,
  subject: Inspection.Subject,
  message: ProcessMessage<unknown>
): void => {
  if (!isAcknowledgedMessage(message) || message.inspection === undefined) return
  const delivery = message.inspection
  inspection.publishUnsafe({
    _tag: "EventSent",
    subject,
    deliveryId: delivery.deliveryId,
    source: delivery.source,
    target: InspectionRuntime.endpoint(subject),
    event: delivery.event,
    causedBy: delivery.causedBy
  })
}

export interface StartInternalOptions {
  readonly detached?: boolean
  readonly id?: string
  readonly sessionId?: string
  readonly emissions?: EmissionRuntime
  readonly onOutcome?: (outcome: RuntimeOutcome<any, any, any>) => Effect.Effect<void>
  readonly onSnapshot?: (
    snapshot: Extract<RuntimeSnapshot<any, any, any>, { readonly status: "active" }>
  ) => Effect.Effect<void>
  readonly onReady?: (
    ref: MachineRef<any, any, any, any>,
    requestStop: Effect.Effect<void>
  ) => Effect.Effect<void>
  readonly onReadySync?: ((ref: MachineRef<any, any, any, any>) => boolean) | undefined
  readonly onStop?: Effect.Effect<void>
  /** Runs synchronously once the process has terminated, with its reference. */
  readonly onStopSync?: (ref: MachineRef<any, any, any, any>) => void
  readonly skipStoppedOutcome?: boolean
  readonly parent?: ProcessEndpoint<unknown>
  readonly runtime: ProcessRuntime
  readonly origin?: Inspection.Origin
  readonly programInvocation?: {
    readonly id: string
    readonly owner: Inspection.Subject
    readonly ownerPath: string
    readonly kind: Inspection.ProgramInvocation["kind"]
  }
  readonly inspectionRoot?: boolean
}

/**
 * Work started by an owner: lazily built process logic, or a child machine
 * whose logic the runtime builds from its definition. A child machine is named
 * rather than wrapped, so a running owner retains no closure for it.
 *
 * @internal
 */
export type OwnedChildSource = (() => ProcessLogic<any, any, any, any, any, any>) | {
  readonly child: ChildMachine.Any
  /** Constructs the child's input, or `undefined` when none is declared. */
  readonly input: (() => unknown) | undefined
}

/** @internal */
interface OwnedChildSpawnOptions {
  readonly key: string
  readonly path: string
  readonly id: string
  readonly duplicateId: string
  readonly onOutcome: (
    isCurrent: () => boolean,
    outcome: RuntimeOutcome<any, any, any>,
    invocationSessionId: string | undefined
  ) => Effect.Effect<void>
  readonly onSnapshot?: (
    isCurrent: () => boolean,
    snapshot: Extract<RuntimeSnapshot<any, any, any>, { readonly status: "active" }>
  ) => Effect.Effect<void>
  readonly programKind?: Inspection.ProgramInvocation["kind"]
}

/** @internal */
export interface OwnedChildRuntime {
  readonly spawn: (
    source: OwnedChildSource,
    options: OwnedChildSpawnOptions
  ) => Effect.Effect<void, any, any>
  /** Stops the child that was spawned with `key`, while its owner holds it. */
  readonly stopKey: (key: string) => Effect.Effect<void>
}

export interface ChildRuntime {
  readonly close: <A, E>(exit: Exit.Exit<A, E>) => Effect.Effect<void>
  readonly spawn: ProcessSpawn
  readonly get: <ChildState, ChildEvent, ChildError, ChildOutput>(
    child: ChildSelector
  ) => Effect.Effect<Option.Option<MachineRef<ChildState, ChildEvent, ChildError, ChildOutput>>>
  readonly changes: <ChildState, ChildEvent, ChildError, ChildOutput>(
    child: ChildSelector
  ) => Stream.Stream<Option.Option<MachineRef<ChildState, ChildEvent, ChildError, ChildOutput>>>
  readonly sendTo: (
    child: ChildSelector,
    event: unknown,
    source?: Inspection.Subject,
    causedBy?: Inspection.Causation
  ) => Effect.Effect<void, StoppedError | MachineSchemaDecodeError>
  readonly deliverTo: (
    child: ChildSelector,
    event: unknown,
    source?: Inspection.Subject,
    causedBy?: Inspection.Causation
  ) => Effect.Effect<void, StoppedError>
  readonly stop: (child: ChildSelector) => Effect.Effect<void>
  readonly owned: OwnedChildRuntime
}

/**
 * Parent endpoint exposed to an owned invocation. Prototype getters and methods
 * keep each running child free of per-child parent endpoint closures.
 */
class OwnedChildParent implements ProcessEndpoint<unknown>, Deliverable {
  startedChild: MachineRef<any, any, any, any> | undefined = undefined

  constructor(
    readonly owner: OwnedChildRuntimeImpl,
    readonly childId: string,
    readonly token: symbol,
    readonly ownerKey: string
  ) {}

  get id(): string {
    return this.owner.self.id
  }

  get sessionId(): string {
    return this.owner.self.sessionId
  }

  get inspectionSubject(): Inspection.Subject | undefined {
    return this.owner.self.inspectionSubject
  }

  get stop(): Effect.Effect<void> {
    return this.owner.self.stop
  }

  isCurrent(): boolean {
    const entry = this.owner.registry.children.get(this.childId)
    return entry?.token === this.token && entry.ownerKey === this.ownerKey && entry.ownerActive === true
  }

  unregister(): void {
    unregisterChild(this.owner.registry, this.childId, this.token)
  }

  send(event: unknown): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> {
    return this.isCurrent() ? this.owner.self.send(event) : Effect.void
  }

  sendInspected(
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> {
    return this.isCurrent() ? sendEndpoint(this.owner.self, event, source, causedBy) : Effect.void
  }

  [deliverEvent](
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ): Effect.Effect<void, StoppedError> {
    return this.isCurrent() ? deliverToEndpoint(this.owner.self, event, source, causedBy) : Effect.void
  }

  get [acknowledgedSend]():
    | ((event: unknown) => Effect.Effect<AcknowledgedDelivery<unknown>, unknown | StoppedError>)
    | undefined
  {
    const send = this.owner.sendAcknowledged
    if (send === undefined) return undefined
    return (event: unknown) => this.isCurrent() ? send(event) : Effect.interrupt
  }
}

class OwnedChildRuntimeImpl implements OwnedChildRuntime {
  private scopedServices: Context.Context<any> | undefined

  constructor(
    readonly registry: ChildRegistry,
    readonly self: ProcessEndpoint<any>,
    private readonly runtime: ProcessRuntime,
    private readonly services?: Context.Context<any>,
    readonly sendAcknowledged?: (
      event: unknown
    ) => Effect.Effect<AcknowledgedDelivery<unknown>, unknown | StoppedError>
  ) {}

  private has(key: string): boolean {
    for (const entry of this.registry.children.values()) {
      if (entry.ownerActive && entry.ownerKey === key) return true
    }
    return false
  }

  private stopEntry(entry: ChildEntry): Effect.Effect<void> {
    entry.ownerActive = false
    return entry._tag === "Started" ? entry.ref.stop : Effect.void
  }

  spawn(
    source: OwnedChildSource,
    options: OwnedChildSpawnOptions
  ): Effect.Effect<void, any, any> {
    const token = Symbol()
    const id = options.id
    const key = options.key
    const onOutcome = options.onOutcome
    const onSnapshot = options.onSnapshot
    const parent = new OwnedChildParent(this, id, token, key)
    return Effect.suspend(() => {
      if (this.registry.closed) return Effect.interrupt
      if (this.registry.children.size > 0 && (this.has(key) || this.registry.children.has(id))) {
        return Effect.fail(new ChildAlreadyExistsError({ id: options.duplicateId }))
      }
      const logic = typeof source === "function"
        ? source()
        : this.runtime.makeChildLogic(source.child.machine, source.input?.())
      const descriptor = typeof source === "function" ? undefined : source.child
      const scope = this.registry.scope ??= Scope.makeUnsafe("parallel")
      this.registry.children.set(id, {
        _tag: "Starting",
        token,
        ownerKey: key,
        ownerActive: true
      })
      const isCurrent = () => parent.isCurrent()
      const startOptions: { -readonly [K in keyof StartInternalOptions]: StartInternalOptions[K] } = {
        detached: true,
        id,
        onOutcome: (outcome) => onOutcome(isCurrent, outcome, parent.startedChild?.sessionId),
        ...(onSnapshot === undefined
          ? undefined
          : { onSnapshot: (snapshot) => onSnapshot(isCurrent, snapshot) }),
        onReadySync: (child) => {
          parent.startedChild = child
          startOptions.onReadySync = undefined
          return registerChild(this.registry, id, token, child, descriptor)
        },
        onStopSync: () => parent.unregister(),
        skipStoppedOutcome: true,
        parent,
        runtime: this.runtime,
        ...(this.runtime.inspection === undefined
          ? undefined
          : {
            origin: { _tag: "Invoke" as const, ownerPath: options.path, invokeId: options.duplicateId },
            ...(options.programKind === undefined || this.self.inspectionSubject === undefined
              ? undefined
              : {
                programInvocation: {
                  id: options.duplicateId,
                  owner: this.self.inspectionSubject,
                  ownerPath: options.path,
                  kind: options.programKind
                }
              })
          })
      }
      const execution = logic.execution
      const synchronous = this.services !== undefined && onSnapshot === undefined &&
        execution?._tag === "Compiled" && execution.childless && execution.drain._tag === "Owned" &&
        execution.initialSync !== undefined
      const start = synchronous
        ? this.runtime.startCompiledSync(
          logic,
          startOptions,
          this.scopedServices ??= Context.add(this.services, Scope.Scope, scope),
          this.runtime.nextSessionIdSync()
        )
        : this.runtime.start(logic, startOptions)
      const guarded = start.pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) return Effect.void
          parent.unregister()
          return parent.startedChild === undefined ? Effect.void : parent.startedChild.stop
        })
      )
      return (synchronous ? guarded : Scope.provide(guarded, scope)).pipe(Effect.asVoid)
    })
  }

  stopKey(key: string): Effect.Effect<void> {
    return Effect.suspend(() => {
      for (const entry of this.registry.children.values()) {
        if (entry.ownerActive && entry.ownerKey === key) return this.stopEntry(entry)
      }
      return Effect.void
    })
  }
}

const noChildChanges = Stream.succeed(Option.none()).pipe(Stream.concat(Stream.never))
export const noInspectInitial = (_paths: ReadonlyArray<string>, _microsteps?: ReadonlyArray<unknown>): void => {}
export const noCausation = (): Inspection.Causation | undefined => undefined
export const EmissionsClosed: unique symbol = Symbol("effect/Machine/EmissionsClosed")

export type LazyEmissions = PubSub.PubSub<unknown> | typeof EmissionsClosed | undefined

export interface EmissionRuntime {
  readonly emit: (event: unknown) => Effect.Effect<void>
  readonly close: () => Effect.Effect<void>
  readonly stream: Stream.Stream<unknown>
}

export const makeEmissionRuntime = (): EmissionRuntime => {
  let emissions: LazyEmissions
  const getOrCreate: Effect.Effect<PubSub.PubSub<unknown> | undefined> = Effect.suspend(() => {
    const observed = emissions
    if (observed === EmissionsClosed) return Effect.succeed(undefined)
    if (observed !== undefined) return Effect.succeed(observed)
    return PubSub.unbounded<unknown>().pipe(
      Effect.flatMap((candidate) =>
        Effect.sync(() => {
          const latest = emissions
          if (latest === EmissionsClosed) return [undefined, true] as const
          if (latest !== undefined) return [latest, true] as const
          emissions = candidate
          return [candidate, false] as const
        }).pipe(
          Effect.flatMap(([selected, discard]) =>
            discard ? PubSub.shutdown(candidate).pipe(Effect.as(selected)) : Effect.succeed(selected)
          )
        )
      )
    )
  })
  return {
    emit: (event) =>
      Effect.suspend(() =>
        emissions === undefined || emissions === EmissionsClosed
          ? Effect.void
          : PubSub.publish(emissions, event).pipe(Effect.asVoid)
      ),
    close: () => {
      const observed = emissions
      emissions = EmissionsClosed
      return observed === undefined || observed === EmissionsClosed ? Effect.void : PubSub.shutdown(observed)
    },
    stream: Stream.unwrap(
      getOrCreate.pipe(
        Effect.map((emissions) => emissions === undefined ? Stream.empty : Stream.fromPubSub(emissions))
      )
    )
  }
}

export const childlessRuntime: ChildRuntime = {
  close: () => Effect.void,
  spawn: (() => Effect.die(new Error("Childless machine logic cannot spawn a process"))),
  get: () => Effect.succeed(Option.none()),
  changes: () => noChildChanges,
  sendTo: () => Effect.void,
  deliverTo: () => Effect.void,
  stop: () => Effect.void,
  owned: {
    spawn: () => Effect.die(new Error("Childless machine logic cannot spawn an owned process")),
    stopKey: () => Effect.void
  }
}

export const makeChildRuntimeSync = (
  self: ProcessEndpoint<any>,
  runtime: ProcessRuntime,
  services?: Context.Context<any>,
  sendAcknowledged?: (
    event: unknown
  ) => Effect.Effect<AcknowledgedDelivery<unknown>, unknown | StoppedError>
): ChildRuntime => {
  // Child-registry decisions are synchronous and every access below runs in
  // one Effect.sync / Effect.suspend step. Keep the unobserved representation
  // compact; selector-specific handoffs are installed only while
  // childChanges streams are running.
  const registry: ChildRegistry = {
    closed: false,
    children: new Map(),
    observers: undefined,
    scope: undefined
  }

  const close = <A, E>(exit: Exit.Exit<A, E>): Effect.Effect<void> =>
    Effect.suspend(() => {
      if (registry.closed) {
        return Effect.void
      }
      registry.closed = true
      if (registry.scope === undefined) {
        return Effect.void
      }
      const finalizers = Scope.closeUnsafe(registry.scope, exit)
      let first: Effect.Effect<void> | undefined
      let rest: Array<Effect.Effect<void>> | undefined
      for (const entry of registry.children.values()) {
        if (entry._tag !== "Started") {
          continue
        }
        if (first === undefined) {
          first = entry.ref.stop
        } else {
          rest ??= [first]
          rest.push(entry.ref.stop)
        }
      }
      if (finalizers !== undefined) {
        if (first === undefined) {
          first = finalizers
        } else {
          rest ??= [first]
          rest.push(finalizers)
        }
      }
      const cleanup = rest ?? first
      return cleanup === undefined
        ? Effect.void
        : Array.isArray(cleanup)
        ? Effect.all(cleanup, { concurrency: "unbounded", discard: true })
        : cleanup
    })

  const unregister = (
    key: ChildKey,
    token: symbol
  ): Effect.Effect<void> => Effect.sync(() => unregisterChild(registry, key, token))

  const register = (
    key: ChildKey,
    token: symbol,
    ref: MachineRef<any, any, any, any>,
    descriptor: ChildDescriptor | undefined
  ): Effect.Effect<boolean> => Effect.sync(() => registerChild(registry, key, token, ref, descriptor))

  const get: ChildRuntime["get"] = (child) => {
    const id = typeof child === "string" ? child : child.id
    return Effect.sync(() => {
      if (registry.closed) {
        return Option.none()
      }
      const entry = registry.children.get(id)
      return entry !== undefined && matchesChild(entry, child)
        ? Option.some(entry.ref)
        : Option.none()
    })
  }

  const changes: ChildRuntime["changes"] = (child) => {
    const id = typeof child === "string" ? child : child.id
    return Stream.fromChannel(
      Channel.fromTransform((_, streamScope) =>
        Effect.sync((): ChildObserver => ({ child, id, values: undefined, waiter: undefined })).pipe(
          Effect.flatMap((observer) => {
            const removeObserver = Effect.sync(() => {
              if (registry.observers !== undefined) {
                registry.observers.delete(observer)
                if (registry.observers.size === 0) {
                  registry.observers = undefined
                }
              }
              observer.values = undefined
              observer.waiter = undefined
            })
            return Scope.addFinalizer(streamScope, removeObserver).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  if (!registry.closed && streamScope.state._tag !== "Closed") {
                    registry.observers ??= new Set()
                    registry.observers.add(observer)
                  }
                  offerChildObservation(observer, selectRegistryChild(registry, id, child))
                })
              ),
              Effect.as(takeChildObservations(observer))
            )
          })
        )
      )
    )
  }

  const sendTo = (
    child: ChildSelector,
    event: unknown,
    source?: Inspection.Subject,
    causedBy?: Inspection.Causation
  ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> => {
    const id = typeof child === "string" ? child : child.id
    return Effect.suspend(() => {
      if (registry.closed) {
        return Effect.void
      }
      const entry = registry.children.get(id)
      return entry !== undefined && matchesChild(entry, child)
        ? sendMachineTarget(entry.ref, event, source, causedBy)
        : Effect.void
    })
  }

  const deliverTo = (
    child: ChildSelector,
    event: unknown,
    source?: Inspection.Subject,
    causedBy?: Inspection.Causation
  ): Effect.Effect<void, StoppedError> => {
    const id = typeof child === "string" ? child : child.id
    return Effect.suspend(() => {
      if (registry.closed) {
        return Effect.void
      }
      const entry = registry.children.get(id)
      return entry !== undefined && matchesChild(entry, child)
        ? deliverToChild(entry.ref, event, source, causedBy)
        : Effect.void
    })
  }

  const stop = (child: ChildSelector): Effect.Effect<void> => {
    const id = typeof child === "string" ? child : child.id
    return Effect.suspend(() => {
      if (registry.closed) {
        return Effect.void
      }
      const entry = registry.children.get(id)
      return entry !== undefined && matchesChild(entry, child)
        ? entry.ref.stop
        : Effect.void
    })
  }

  function spawn<const Child extends ChildMachine.Any>(
    child: Child & ChildMachine.Executable<Child> & ChildMachine.ParentCompatibility<Child, unknown>,
    ...options: ChildMachine.SpawnArgs<Child>
  ): Effect.Effect<
    ChildMachine.Ref<Child>,
    ChildAlreadyExistsError | ChildMachine.StartError<Child>,
    ChildMachine.StartRequirements<Child>
  >
  function spawn<ChildState, ChildEvent, ChildError, ChildRequirements, ChildOutput, ChildInitialError = never>(
    logic: ProcessLogic<ChildState, ChildEvent, ChildError, ChildRequirements, ChildOutput, ChildInitialError>
  ): Effect.Effect<
    MachineRef<ChildState, ChildEvent, ChildError, ChildOutput>,
    ChildInitialError,
    Exclude<ChildRequirements, Scope.Scope>
  >
  function spawn<ChildState, ChildEvent, ChildError, ChildRequirements, ChildOutput, ChildInitialError = never>(
    logic: ProcessLogic<ChildState, ChildEvent, ChildError, ChildRequirements, ChildOutput, ChildInitialError>,
    spawnOptions: {
      readonly id: string
      readonly descriptor?: ChildDescriptor
      readonly onOutcome?: (
        outcome: RuntimeOutcome<ChildState, ChildError, ChildOutput>
      ) => Effect.Effect<void>
      readonly [activeSnapshotObserver]?: (
        snapshot: Extract<RuntimeSnapshot<ChildState, ChildError, ChildOutput>, { readonly status: "active" }>
      ) => Effect.Effect<void>
    }
  ): Effect.Effect<
    MachineRef<ChildState, ChildEvent, ChildError, ChildOutput>,
    ChildAlreadyExistsError | ChildInitialError,
    Exclude<ChildRequirements, Scope.Scope>
  >
  function spawn(
    logicOrChild: ProcessLogic<any, any, any, any, any, any> | ChildMachine.Any,
    options?: {
      readonly id: string
      readonly descriptor?: ChildDescriptor
      readonly onOutcome?: (
        outcome: RuntimeOutcome<any, any, any>
      ) => Effect.Effect<void>
      readonly [activeSnapshotObserver]?: (
        snapshot: Extract<RuntimeSnapshot<any, any, any>, { readonly status: "active" }>
      ) => Effect.Effect<void>
    } | { readonly input?: unknown }
  ): Effect.Effect<MachineRef<any, any, any, any>, any, any> {
    const descriptor = isChildMachine(logicOrChild) ? logicOrChild : undefined
    const logic = descriptor === undefined
      ? logicOrChild as ProcessLogic<any, any, any, any, any, any>
      : runtime.makeChildLogic(
        descriptor.machine,
        (options as { readonly input?: unknown } | undefined)?.input
      )
    const spawnOptions = descriptor === undefined
      ? options as {
        readonly id: string
        readonly descriptor?: ChildDescriptor
        readonly onOutcome?: (outcome: RuntimeOutcome<any, any, any>) => Effect.Effect<void>
        readonly [activeSnapshotObserver]?: (
          snapshot: Extract<RuntimeSnapshot<any, any, any>, { readonly status: "active" }>
        ) => Effect.Effect<void>
      } | undefined
      : { id: descriptor.id, descriptor }
    const token = Symbol()
    const key = spawnOptions?.id ?? token
    let startedChild: MachineRef<any, any, any, any> | undefined
    return Effect.suspend(() => {
      if (registry.closed) {
        return Effect.interrupt
      }
      if (typeof key === "string" && (registry.children.has(key) || isReservedChildId(key))) {
        return Effect.fail(new ChildAlreadyExistsError({ id: key }))
      }
      registry.scope ??= Scope.makeUnsafe("parallel")
      registry.children.set(key, { _tag: "Starting", token })
      return runtime.start(logic, {
        detached: true,
        ...(spawnOptions?.id === undefined ? undefined : { id: spawnOptions.id }),
        ...(spawnOptions?.onOutcome === undefined ? undefined : { onOutcome: spawnOptions.onOutcome }),
        ...(spawnOptions?.[activeSnapshotObserver] === undefined
          ? undefined
          : { onSnapshot: spawnOptions[activeSnapshotObserver] }),
        onReady: (child, requestChildStop) =>
          Effect.sync(() => {
            startedChild = child
          }).pipe(
            Effect.andThen(register(key, token, child, spawnOptions?.descriptor)),
            Effect.flatMap((registered) => registered ? Effect.void : requestChildStop)
          ),
        onStop: unregister(key, token),
        parent: self,
        runtime,
        origin: { _tag: "Spawn", address: spawnOptions?.id }
      }).pipe(
        Effect.onExit((exit) =>
          Exit.isFailure(exit)
            ? unregister(key, token).pipe(
              Effect.andThen(startedChild === undefined ? Effect.void : startedChild.stop)
            )
            : Effect.void
        ),
        Scope.provide(registry.scope)
      )
    })
  }

  return {
    close,
    spawn,
    get,
    changes,
    sendTo,
    deliverTo,
    stop,
    owned: new OwnedChildRuntimeImpl(registry, self, runtime, services, sendAcknowledged)
  }
}

export const makeChildRuntime = (
  self: ProcessEndpoint<any>,
  runtime: ProcessRuntime,
  services?: Context.Context<any>,
  sendAcknowledged?: (
    event: unknown
  ) => Effect.Effect<AcknowledgedDelivery<unknown>, unknown | StoppedError>
): Effect.Effect<ChildRuntime> => Effect.sync(() => makeChildRuntimeSync(self, runtime, services, sendAcknowledged))

export type StartProcess = <
  State,
  Event,
  Error = never,
  Requirements = never,
  Output = never,
  InitialError = never
>(
  logic: ProcessLogic<State, Event, Error, Requirements, Output, InitialError>,
  options: StartInternalOptions
) => Effect.Effect<
  MachineRef<State, Event, Error, Output>,
  InitialError,
  Requirements
>
