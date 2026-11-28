/**
 * The local process: one driver for every logic that LocalMachine runs. A
 * machine drains its mailbox through its compiled execution, and other logic
 * runs as a resident program that receives from the same mailbox.
 */
import * as Cause from "effect/Cause"
import * as Channel from "effect/Channel"
import * as Context from "effect/Context"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Option from "effect/Option"
import * as PubSub from "effect/PubSub"
import type { SchedulerDispatcher } from "effect/Scheduler"
import * as Semaphore from "effect/Semaphore"
import * as Stream from "effect/Stream"
import type * as Take from "effect/Take"
import type { Inspection } from "../../LocalMachine.js"
import type { MachineTarget } from "../../Machine.js"
import { type ChildSelector } from "./childRegistry.js"
import { MachineSchemaDecodeError, StoppedError } from "./errors.js"
import * as InspectionRuntime from "./inspectionRuntime.js"
import { classifyOutcome } from "./observation.js"
import {
  type AcknowledgedDelivery,
  AcknowledgedMessageTypeId,
  acknowledgedSend,
  childlessRuntime,
  type ChildRuntime,
  closeCompactMailbox,
  closeProcessMailbox,
  type CompactProcessMailbox,
  type CompiledProcessContext,
  type CompiledProcessExecution,
  type CompiledProcessInitial,
  decodeDelivered,
  decodeSent,
  type Deliverable,
  deliverEvent,
  deliverFromProcess,
  deliverMachineTarget,
  type EmissionRuntime,
  EmissionsClosed,
  type EventDecoder,
  executionIsChildless,
  failAcknowledgedMessage,
  inspectionSubject,
  isAcknowledgedMessage,
  isMachineTarget,
  type LazyEmissions,
  type MachineRef,
  makeChildRuntimeSync,
  makeInspectedMessage,
  makeProcessMailbox,
  messageCausation,
  messageEvent,
  noInspectInitial,
  notifyActiveSnapshot,
  offerCompactMailbox,
  offerProcessMailbox,
  type OwnedChildRuntime,
  pollCompactMailbox,
  type ProcessEndpoint,
  type ProcessInitialContext,
  type ProcessLogic,
  type ProcessMailbox,
  type ProcessMessage,
  type ProcessRunContext,
  type ProcessRuntime,
  publishInspectedSent,
  receiveProcessMailbox,
  RefusedEvent,
  type RuntimeSnapshot,
  sendMachineTarget,
  sentOf,
  snapshotObserver,
  type StartInternalOptions,
  type StartProcess,
  stopAcknowledgedMessage,
  succeedAcknowledgedMessage,
  type VersionedSnapshot,
  WorkMessage
} from "./runtimeProtocol.js"

const CompiledStoppedCompletion: unique symbol = Symbol("effect/Machine/CompiledStoppedCompletion")

type CompiledCompletion =
  | Effect.Effect<unknown, unknown>
  | typeof CompiledStoppedCompletion

type CompiledLifecycle = "Active" | "TerminationRequested" | "Completed"
type CompiledRunState = "Initializing" | "Idle" | "Draining"

/**
 * The endpoint of a local process: what its work, its children, and its parent
 * see as `self` or `parent`. Caller-awaited `send` and `sendInspected` reject
 * events refused by the machine's schema and keep the machine running, while
 * `[deliverEvent]` delivers transition commands and internal work reports.
 * Prototype getters and methods keep an endpoint to one reference slot with no
 * eager `stop` Effect or closure.
 */
class CompiledAddress implements ProcessEndpoint<unknown>, Deliverable {
  constructor(private readonly process: LocalProcess) {}
  get id(): string {
    return this.process.id
  }
  get sessionId(): string {
    return this.process.sessionId
  }
  get inspectionSubject(): Inspection.Subject | undefined {
    return this.process.inspectionSubject
  }
  get stop(): Effect.Effect<void> {
    return Effect.suspend(() => this.process.stopFromProcess())
  }
  send(event: unknown): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> {
    return this.process.send(event)
  }
  sendInspected(
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> {
    return this.process.sendPublic(event, source, causedBy)
  }
  [deliverEvent](
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ): Effect.Effect<void, StoppedError> {
    return this.process.deliver(event, source, causedBy)
  }
  [deliverFromProcess](
    target: MachineTarget<unknown> | ChildSelector,
    event: unknown
  ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> {
    return this.process.deliverTo(target, event)
  }
}

/**
 * A local process.
 *
 * All long-lived state is stored directly on this object. Operations are
 * implemented by shared prototype methods, and public Effect / Stream values
 * are materialized only when accessed. `MachineProcess` drains a compiled
 * execution, and `LogicProcess` runs other logic as a resident program.
 */
abstract class LocalProcess implements MachineRef<any, any, any, any> {
  readonly id: string
  readonly sessionId: string
  readonly inspectionSubject?: Inspection.Subject
  readonly send: (event: unknown) => Effect.Effect<void, StoppedError | MachineSchemaDecodeError>
  sendInspected(
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> {
    return this.sendPublic(event, source, causedBy)
  }
  [deliverEvent](
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ): Effect.Effect<void, StoppedError> {
    return this.deliver(event, source, causedBy)
  }
  [snapshotObserver](observer: () => void): () => void {
    const observers = this.snapshotObservers ??= new Set()
    observers.add(observer)
    return () => {
      observers.delete(observer)
    }
  }

  protected readonly mailbox: CompactProcessMailbox<unknown> = {
    items: undefined,
    index: 0,
    closed: false
  }
  protected readonly address: CompiledAddress
  private childRuntime: ChildRuntime = childlessRuntime
  protected processScope!: ProcessInitialContext<unknown>
  protected processContext: ProcessRunContext<unknown, unknown> | undefined
  private compiledContext: CompiledProcessContext<unknown, unknown> | undefined
  protected current!: VersionedSnapshot<unknown, unknown, unknown>
  /**
   * `Active` has no terminal payload, `TerminationRequested` owns
   * `termination` and its optional reserved snapshot, and `Completed` owns
   * `completion`. `runState` independently tracks worker activity.
   */
  protected lifecycle: CompiledLifecycle = "Active"
  protected runState: CompiledRunState = "Initializing"
  private completion: CompiledCompletion | undefined
  private waiter: Deferred.Deferred<unknown, unknown> | undefined
  private termination: CompiledTermination | undefined
  private terminationSnapshot: RuntimeSnapshot<unknown, unknown, unknown> | undefined
  protected worker: Fiber.Fiber<any, never> | undefined
  private interruptRequested = false
  private offerRevision = 0
  private snapshotObservers: Set<() => void> | undefined
  private changesFlushScheduled = false
  protected inFlightMessage: ProcessMessage<unknown> | undefined
  private readonly externalEmissions: EmissionRuntime | undefined
  private emissionsPubSub: LazyEmissions
  private readonly programInvocation?: Inspection.ProgramInvocation
  private initialEntryPaths?: ReadonlyArray<string>
  private initialMicrosteps?: ReadonlyArray<unknown>
  private initializing?: boolean

  constructor(
    protected readonly logic: ProcessLogic<any, any, any, any, any, any>,
    protected readonly options: StartInternalOptions,
    protected readonly services: Context.Context<any>,
    sessionId: string
  ) {
    this.sessionId = sessionId
    this.id = options.id ?? sessionId
    const inspector = options.runtime.inspection
    if (inspector !== undefined) {
      this.inspectionSubject = inspectionSubject(logic, this.id, sessionId)
      this.initializing = true
      if (options.programInvocation !== undefined) this.programInvocation = { ...options.programInvocation, sessionId }
    }
    this.externalEmissions = options.emissions
    this.send = inspector === undefined
      ? (event) => this.offerMessage(event, "Sent")
      : (event) => this.sendPublic(event, undefined, undefined)
    this.address = new CompiledAddress(this)
  }

  protected get inspector(): InspectionRuntime.Runtime | undefined {
    return this.options.runtime.inspection
  }

  private causation(): Inspection.Causation | undefined {
    return messageCausation(this.inFlightMessage, this.initializing === true)
  }

  private publishCreated(): void {
    const inspector = this.inspector
    const subject = this.inspectionSubject
    if (inspector === undefined || subject === undefined) return
    inspector.publishUnsafe(
      this.programInvocation === undefined
        ? {
          _tag: "Created",
          subject,
          parent: this.options.parent?.inspectionSubject,
          origin: this.options.origin ?? { _tag: "Root" },
          definition: this.logic.inspection?.definition
        }
        : {
          _tag: "ProgramInvocationStarted",
          subject: this.programInvocation.owner,
          invocation: this.programInvocation
        }
    )
  }

  private publishInitialized(state: unknown): void {
    this.initializing = false
    if (this.programInvocation !== undefined) return
    const inspector = this.inspector
    const subject = this.inspectionSubject
    if (inspector === undefined || subject === undefined) return
    inspector.publishUnsafe({
      _tag: "Initialized",
      subject,
      snapshot: { status: "active", state },
      initialEntryPaths: this.initialEntryPaths ?? [],
      microsteps: InspectionRuntime.microsteps({ microsteps: this.initialMicrosteps ?? [] })
    })
  }

  private publishStartFailed(cause: Cause.Cause<unknown>): void {
    this.initializing = false
    const inspector = this.inspector
    const subject = this.inspectionSubject
    if (inspector === undefined || subject === undefined) return
    inspector.publishUnsafe(
      this.programInvocation === undefined
        ? { _tag: "StartFailed", subject, cause }
        : {
          _tag: "ProgramInvocationStopped",
          subject: this.programInvocation.owner,
          invocation: this.programInvocation,
          exit: Exit.failCause(cause)
        }
    )
  }

  protected get execution(): CompiledProcessExecution<any, any, any, any, any, any> {
    return this.logic.execution as CompiledProcessExecution<any, any, any, any, any, any>
  }

  /** Decodes a public event as it enters the mailbox; only a machine decodes. */
  protected get decodeEvent(): EventDecoder | undefined {
    const execution = this.logic.execution
    return execution?._tag === "Compiled" ? execution.decodeEvent : undefined
  }

  protected get childless(): boolean {
    return executionIsChildless(this.logic.execution)
  }

  /** The children of this process, as its logic spawns them. */
  protected abstract makeChildRuntime(): ChildRuntime

  /** Enqueues a message that the mailbox accepts. */
  protected enqueue(message: ProcessMessage<unknown>): void {
    offerCompactMailbox(this.mailbox, message)
  }

  protected closeMailbox(): void {
    closeCompactMailbox(this.mailbox)
  }

  protected prepareCompiledContext(initialized: object): void {
    this.compiledContext = new CompiledProcessContextImpl(this.processScope, this.childRuntime.owned, this)
    if ("executionState" in initialized) {
      this.compiledContext.executionState = (initialized as { readonly executionState: unknown }).executionState
    }
  }

  /** Prepares how the process runs once its initial state is known. */
  protected abstract prepareRun(initialized: object): void

  /** Runs the process once it is initialized and its startup hooks ran. */
  protected abstract run(): Effect.Effect<void, never, any>

  /** The run state of an initialized process that does not run yet. */
  protected abstract get initializedRunState(): CompiledRunState

  initializeCompiledSync(): Effect.Effect<MachineRef<any, any, any, any>, unknown> {
    this.publishCreated()
    const childless = this.childless
    if (!childless) this.childRuntime = this.makeChildRuntime()
    const parent = this.options.parent
    this.processScope = {
      self: this.address,
      parent,
      spawn: this.childRuntime.spawn,
      emit: (event) => this.emitEvent(event),
      sendTo: (target: unknown, event: unknown) =>
        isMachineTarget(target)
          ? this.inspector === undefined
            ? sendMachineTarget(target, event, undefined, undefined)
            : sendMachineTarget(target, event, this.inspectionSubject, this.causation())
          : this.childRuntime.sendTo(
            target as ChildSelector,
            event,
            this.inspectionSubject,
            this.causation()
          ),
      stopChild: this.childRuntime.stop,
      failCause: (cause: Cause.Cause<unknown>) => this.failCause(cause),
      inspectInitial: this.inspector === undefined
        ? noInspectInitial
        : (paths, microsteps = []) => {
          this.initialEntryPaths = paths
          this.initialMicrosteps = microsteps
        }
    }
    const compiledInitial = this.execution.initialSync!
    let initialized: CompiledInitialized
    try {
      initialized = compiledInitial(this.processScope)
    } catch (error) {
      this.runState = "Idle"
      this.publishStartFailed(Cause.fail(error))
      return Effect.fail(error)
    }
    this.runState = "Idle"
    this.current = {
      revision: 0,
      terminalizing: false,
      changes: undefined,
      snapshot: { status: "active", state: initialized.state }
    }
    this.publishInitialized(initialized.state)
    this.prepareCompiledContext(initialized)
    if (this.options.onReadySync !== undefined && !this.options.onReadySync(this)) {
      this.requestTerminationSync({ _tag: "Stopped" })
    }
    if (initialized.done === true && this.lifecycle === "Active") {
      this.requestTerminationSync({ _tag: "Done", output: initialized.output })
    }
    if (
      initialized.done === false && childless &&
      this.lifecycle === "Active" &&
      this.mailbox.items === undefined
    ) {
      return Effect.succeed(this)
    }
    this.runState = "Draining"
    return Effect.provideContext(this.drainRuntime(), this.services).pipe(Effect.as(this))
  }

  initialize(): Effect.Effect<MachineRef<any, any, any, any>, unknown, any> {
    const self = this
    return Effect.gen(function*() {
      self.publishCreated()
      if (!self.childless) self.childRuntime = self.makeChildRuntime()
      const parent = self.options.parent
      self.processScope = {
        self: self.address,
        parent,
        spawn: self.childRuntime.spawn,
        emit: (event) => self.emitEvent(event),
        sendTo: (target: unknown, event: unknown) =>
          isMachineTarget(target)
            ? self.inspector === undefined
              ? sendMachineTarget(target, event, undefined, undefined)
              : sendMachineTarget(target, event, self.inspectionSubject, self.causation())
            : self.childRuntime.sendTo(
              target as ChildSelector,
              event,
              self.inspectionSubject,
              self.causation()
            ),
        stopChild: self.childRuntime.stop,
        failCause: (cause: Cause.Cause<unknown>) => self.failCause(cause),
        inspectInitial: self.inspector === undefined
          ? noInspectInitial
          : (paths, microsteps = []) => {
            self.initialEntryPaths = paths
            self.initialMicrosteps = microsteps
          }
      }

      const cleanupStartupFailure = <A, E>(exit: Exit.Exit<A, E>): Effect.Effect<void> =>
        Exit.isFailure(exit) ? self.childRuntime.close(exit) : Effect.void
      const compiledInitial = self.logic.execution?._tag === "Compiled" ? self.execution.initial : undefined
      const initializeEffect: Effect.Effect<
        {
          readonly state: unknown
          readonly done: boolean | undefined
          readonly output: unknown
        },
        unknown,
        any
      > = compiledInitial === undefined
        ? self.logic.initial(self.processScope).pipe(
          Effect.map((state) => ({ state, done: undefined, output: undefined } as const))
        )
        : compiledInitial(self.processScope)
      const initialized = yield* initializeEffect.pipe(
        Effect.onExit((exit) => {
          if (Exit.isFailure(exit)) self.publishStartFailed(exit.cause)
          return cleanupStartupFailure(exit)
        }),
        Effect.ensuring(Effect.sync(() => {
          self.runState = self.initializedRunState
        }))
      )
      const initial = initialized.state
      self.current = {
        revision: 0,
        terminalizing: false,
        changes: undefined,
        snapshot: { status: "active", state: initial }
      }
      self.publishInitialized(initial)
      self.prepareRun(initialized)

      if (self.options.onReadySync !== undefined && !self.options.onReadySync(self)) {
        yield* self.requestTermination({ _tag: "Stopped" })
      } else if (self.options.onReady !== undefined) {
        yield* self.options.onReady(self, self.requestTermination({ _tag: "Stopped" }).pipe(Effect.asVoid))
      }
      if (self.options.onSnapshot !== undefined) {
        yield* notifyActiveSnapshot(self.options.onSnapshot, { status: "active", state: initial })
      }
      if (initialized.done === true && self.lifecycle === "Active") {
        yield* self.requestTermination({ _tag: "Done", output: initialized.output })
      }

      // A compiled machine startup plan has already settled entry actions,
      // raised events, and eventless transitions. If it is known active and
      // neither startup hooks nor emitted work queued an event, there is no
      // first drain to perform. Future sends observe an idle run state and
      // start the ordinary compiled worker.
      if (
        initialized.done === false && self.childless &&
        self.lifecycle === "Active" && self.mailbox.items === undefined
      ) {
        return self
      }

      yield* self.run()
      return self
    })
  }

  get state(): Effect.Effect<unknown> {
    return Effect.sync(() => this.current.snapshot.state)
  }

  get snapshot(): Effect.Effect<RuntimeSnapshot<unknown, unknown, unknown>> {
    return Effect.sync(() => this.current.snapshot)
  }

  get changes(): Stream.Stream<RuntimeSnapshot<unknown, unknown, unknown>> {
    return this.changesStream()
  }

  get emissions(): Stream.Stream<never> {
    return (this.externalEmissions?.stream ?? this.emissionsStream()) as Stream.Stream<never>
  }

  get join(): Effect.Effect<unknown, unknown> {
    return Effect.suspend(() => {
      if (this.lifecycle === "Completed") {
        return this.resolveCompletion(this.completion!)
      }
      this.waiter ??= Deferred.makeUnsafe<unknown, unknown>()
      return Deferred.await(this.waiter)
    })
  }

  get stop(): Effect.Effect<void> {
    return Effect.uninterruptible(this.stopEffect())
  }

  child(child: ChildSelector): Effect.Effect<Option.Option<any>> {
    return this.childRuntime.get(child)
  }

  childChanges(child: ChildSelector): Stream.Stream<Option.Option<any>> {
    return this.childRuntime.changes(child)
  }

  protected requestTermination(requested: CompiledTermination): Effect.Effect<boolean> {
    return Effect.sync(() => this.requestTerminationSync(requested))
  }

  private hasTerminationRequest(): boolean {
    return this.lifecycle === "TerminationRequested"
  }

  protected requestTerminationSync(requested: CompiledTermination): boolean {
    if (this.lifecycle !== "Active") {
      return false
    }
    this.lifecycle = "TerminationRequested"
    this.termination = requested
    this.terminationSnapshot = this.reserveTermination(requested)
    return true
  }

  private reserveTermination(
    requested: CompiledTermination
  ): RuntimeSnapshot<unknown, unknown, unknown> | undefined {
    const latest = this.current
    if (latest === undefined || latest.terminalizing || latest.snapshot.status !== "active") {
      return undefined
    }
    const snapshot: RuntimeSnapshot<unknown, unknown, unknown> = requested._tag === "Stopped"
      ? { status: "stopped", state: latest.snapshot.state }
      : requested._tag === "Done"
      ? { status: "done", state: latest.snapshot.state, output: requested.output }
      : { status: "failed", state: latest.snapshot.state, cause: requested.cause }
    this.current = { ...latest, terminalizing: true }
    return snapshot
  }

  stopFromProcess(): Effect.Effect<void> {
    const request = this.requestTermination({ _tag: "Stopped" }).pipe(Effect.asVoid)
    return this.runState === "Initializing" ? request : request.pipe(Effect.andThen(Effect.interrupt))
  }

  private failCause(cause: Cause.Cause<unknown>): Effect.Effect<void> {
    const requested = { _tag: "Failure", cause } as const
    return this.requestTermination(requested).pipe(
      Effect.flatMap((accepted) =>
        accepted
          ? Effect.forkDetach(this.settleRequestedTermination()).pipe(Effect.asVoid)
          : Effect.void
      )
    )
  }

  /**
   * A caller-awaited `send`: an event that the schema refuses is rejected, and
   * the machine keeps running. A machine that has ended rejects first.
   */
  sendPublic(
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> {
    if (this.inspector === undefined) return this.offerMessage(event, "Sent")
    return Effect.suspend((): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> => {
      if (this.mailbox.closed || this.lifecycle !== "Active") return Effect.fail(new StoppedError())
      const decoded = decodeSent(this.decodeEvent, event)
      return decoded._tag === "Rejected"
        ? Effect.fail(decoded.error)
        : this.offerEvent(decoded.event, source, causedBy, undefined, event)
    })
  }

  /** Delivers a transition command from this process to a target or child. */
  deliverTo(
    target: MachineTarget<unknown> | ChildSelector,
    event: unknown
  ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> {
    return isMachineTarget(target)
      ? this.inspector === undefined
        ? deliverMachineTarget(target, event, undefined, undefined)
        : deliverMachineTarget(target, event, this.inspectionSubject, this.causation())
      : this.childRuntime.deliverTo(
        target,
        event,
        this.inspectionSubject,
        this.causation()
      )
  }

  /** A transition-command or internal-work delivery. */
  deliver(
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined
  ): Effect.Effect<void, StoppedError> {
    if (this.inspector === undefined) {
      return this.offerMessage(event, "Delivered") as Effect.Effect<void, StoppedError>
    }
    return Effect.suspend(() =>
      this.offerEvent(decodeDelivered(this.decodeEvent, event), source, causedBy, undefined, sentOf(event))
    )
  }

  protected sendAcknowledgedEffect(
    event: unknown,
    sent: unknown = event
  ): Effect.Effect<AcknowledgedDelivery<unknown>, unknown | StoppedError> {
    return Effect.uninterruptibleMask((restore) =>
      Deferred.make<AcknowledgedDelivery<unknown>, unknown>().pipe(
        Effect.flatMap((deferred) =>
          this.offerEvent(event, undefined, undefined, deferred, sent).pipe(
            Effect.andThen(restore(Deferred.await(deferred)))
          )
        )
      )
    )
  }

  private offerEvent(
    event: unknown,
    source: Inspection.Subject | undefined,
    causedBy: Inspection.Causation | undefined,
    deferred: Deferred.Deferred<AcknowledgedDelivery<unknown>, unknown> | undefined,
    sent: unknown
  ): Effect.Effect<void, StoppedError> {
    return Effect.suspend(() => {
      const inspector = this.inspector
      const subject = this.inspectionSubject
      const message: ProcessMessage<unknown> = inspector?.isActive() === true && subject !== undefined &&
          !(event instanceof WorkMessage && sent === undefined)
        ? makeInspectedMessage(
          inspector,
          subject,
          event,
          source,
          causedBy,
          deferred,
          sent
        )
        : deferred === undefined
        ? event
        : { [AcknowledgedMessageTypeId]: true as const, event, deferred }
      return this.offerMessage(message) as Effect.Effect<void, StoppedError>
    })
  }

  /**
   * Offers a message. Without an inspector, `send` and a delivery offer the
   * event as it was sent, and it is decoded here, once the machine is known to
   * run: `"Sent"` rejects a refused event, and `"Delivered"` lets the drain
   * fail the machine with it.
   */
  private offerMessage(
    offered: ProcessMessage<unknown>,
    decoding: "Decoded" | "Sent" | "Delivered" = "Decoded"
  ): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> {
    return Effect.uninterruptible(
      Effect.withFiber((fiber): Effect.Effect<void, StoppedError | MachineSchemaDecodeError> => {
        if (this.mailbox.closed || this.lifecycle !== "Active") {
          return Effect.fail(new StoppedError())
        }
        const execution = this.logic.execution
        const compiled = execution?._tag === "Compiled" ? execution : undefined
        let message = offered
        if (decoding !== "Decoded") {
          const decode = compiled?.decodeEvent
          if (decode !== undefined && (decoding === "Sent" || !(offered instanceof WorkMessage))) {
            // Decoded inline, so a send allocates nothing more than before.
            try {
              message = decode(offered)
            } catch (error) {
              if (decoding === "Sent" && error instanceof MachineSchemaDecodeError) return Effect.fail(error)
              message = new RefusedEvent(error)
            }
          }
        }
        const subject = this.inspectionSubject
        if (subject !== undefined) {
          const inspector = this.inspector
          if (inspector !== undefined) publishInspectedSent(inspector, subject, message)
        }
        this.offerRevision += 1
        // Initialization drains whatever it queued once it finishes, and an
        // idle machine has an empty mailbox, so it receives the message directly.
        if (this.runState !== "Idle") {
          this.enqueue(message)
          return Effect.void
        }
        const context = this.compiledContext
        const runSync = context !== undefined && compiled !== undefined && compiled.drain._tag === "Owned"
          ? compiled.drain.runSync
          : undefined
        // An idle machine drains in the sender's turn, so a transition that
        // completes synchronously is committed before `send` returns. Sends
        // that arrive while draining only enqueue.
        this.runState = "Draining"
        if (runSync !== undefined) {
          let remaining: Effect.Effect<Option.Option<unknown>, unknown, unknown> | undefined
          try {
            remaining = runSync(context!, message)
          } catch (error) {
            remaining = Effect.die(error)
          }
          // Snapshot observers may stop the machine while it drains.
          if (remaining !== undefined || this.hasTerminationRequest()) {
            return this.startWorker(remaining)
          }
          this.runState = "Idle"
          this.scheduleChangesFlush(fiber.currentDispatcher)
          return Effect.void
        }
        this.enqueue(message)
        return this.startWorker(undefined)
      })
    )
  }

  /**
   * Starts the worker immediately, so it runs in the sender's turn until its
   * first asynchronous boundary. `first` replaces the first drain pass when the
   * sender has already drained synchronously up to effectful work.
   */
  private startWorker(
    first: Effect.Effect<Option.Option<unknown>, unknown, unknown> | undefined
  ): Effect.Effect<void> {
    const drain = Effect.provideContext(this.drainRuntime(first), this.services)
    const fork = this.options.detached === true
      ? Effect.forkDetach(drain, { startImmediately: true })
      : Effect.forkChild(drain, { startImmediately: true })
    return fork.pipe(
      Effect.flatMap((fiber) =>
        Effect.sync(() => {
          // A drain that settled before the fork returned has already
          // released its worker slot and must not be recorded as running.
          if (fiber.pollUnsafe() === undefined) {
            this.worker = fiber
          }
          if (!this.interruptRequested) {
            return false
          }
          this.interruptRequested = false
          return true
        }).pipe(
          // The worker started in the sender's turn and may be waiting for
          // the sender to finish, such as an invocation its transition
          // interrupts, so the sender must not wait for the interruption.
          // Whoever requested the stop already awaits completion.
          Effect.flatMap((interrupt) => interrupt ? Effect.forkDetach(this.interruptAndFinish(fiber)) : Effect.void)
        )
      ),
      Effect.asVoid
    )
  }

  private stopEffect(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.lifecycle === "Completed") {
        return Effect.void
      }
      if (this.finishIdleChildlessStop()) {
        return Effect.void
      }
      const requested = { _tag: "Stopped" } as const
      return this.requestTermination(requested).pipe(
        Effect.flatMap((accepted) =>
          accepted
            ? this.settleRequestedTermination()
            : this.awaitCompletion()
        )
      )
    })
  }

  private finishIdleChildlessStop(): boolean {
    if (
      !this.childless || this.runState !== "Idle" || this.worker !== undefined ||
      this.lifecycle !== "Active" ||
      (this.options.onOutcome !== undefined && this.options.skipStoppedOutcome !== true) ||
      this.options.onStop !== undefined ||
      this.inspector !== undefined ||
      this.current.changes !== undefined ||
      this.externalEmissions !== undefined ||
      (this.emissionsPubSub !== undefined && this.emissionsPubSub !== EmissionsClosed) ||
      this.current.terminalizing || this.current.snapshot.status !== "active"
    ) {
      return false
    }
    // No emission stream was ever observed, so closing needs no PubSub shutdown.
    this.emissionsPubSub = EmissionsClosed
    const snapshot = { status: "stopped" as const, state: this.current.snapshot.state }
    this.lifecycle = "TerminationRequested"
    this.termination = { _tag: "Stopped" }
    this.terminationSnapshot = snapshot
    this.closeMailbox()
    this.current = {
      revision: this.current.revision + 1,
      terminalizing: true,
      changes: undefined,
      snapshot
    }
    this.notifySnapshotObservers()
    stopAcknowledgedMessage(this.inFlightMessage)
    this.inFlightMessage = undefined
    this.interruptRequested = false
    if (this.compiledContext !== undefined) {
      this.compiledContext.executionState = undefined
    }
    this.options.onStopSync?.(this)
    this.completion = CompiledStoppedCompletion
    this.lifecycle = "Completed"
    if (this.waiter !== undefined) {
      Deferred.doneUnsafe(this.waiter, this.resolveCompletion(CompiledStoppedCompletion))
      this.waiter = undefined
    }
    return true
  }

  protected settleRequestedTermination(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.runState !== "Draining") {
        return this.finishRequestedTermination()
      }
      if (this.worker === undefined) {
        this.interruptRequested = true
        return this.awaitCompletion()
      }
      return this.interruptAndFinish(this.worker).pipe(
        Effect.andThen(this.awaitCompletion())
      )
    })
  }

  private interruptAndFinish(worker: Fiber.Fiber<any, never>): Effect.Effect<void> {
    return Fiber.interrupt(worker).pipe(
      Effect.andThen(
        Effect.suspend(() =>
          this.lifecycle !== "Completed"
            ? this.finishRequestedTermination()
            : Effect.void
        )
      )
    )
  }

  private awaitCompletion(): Effect.Effect<void> {
    return this.lifecycle !== "Completed"
      ? this.join.pipe(Effect.exit, Effect.asVoid)
      : Effect.void
  }

  private resolveCompletion(completion: CompiledCompletion): Effect.Effect<unknown, unknown> {
    if (completion !== CompiledStoppedCompletion) {
      return completion
    }
    const stopped = Effect.fail(new StoppedError())
    this.completion = stopped
    return stopped
  }

  protected drainRuntime(
    first?: Effect.Effect<Option.Option<unknown>, unknown, unknown>
  ): Effect.Effect<void, never, any> {
    const self = this
    return Effect.uninterruptibleMask((restore) =>
      Effect.gen(function*() {
        let observedRevision = self.offerRevision
        let pending = first
        while (true) {
          if (self.hasTerminationRequest()) {
            return yield* self.finishRequestedTermination()
          }

          const exit = yield* restore(
            Effect.suspend(() => {
              if (pending !== undefined) {
                const continued = pending
                pending = undefined
                return continued
              }
              const drain = self.execution.drain
              return drain._tag === "Process"
                ? drain.run(self.processContext!)
                : drain.run(self.compiledContext!)
            })
          ).pipe(Effect.exit)
          self.flushPendingChanges()
          if (Exit.isFailure(exit)) {
            if (self.lifecycle === "Active") {
              yield* self.requestTermination({ _tag: "Failure", cause: exit.cause })
            }
            return yield* self.finishRequestedTermination()
          }
          if (Option.isSome(exit.value)) {
            yield* self.requestTermination({ _tag: "Done", output: exit.value.value })
            return yield* self.finishRequestedTermination()
          }
          if (self.hasTerminationRequest()) {
            return yield* self.finishRequestedTermination()
          }

          if (self.offerRevision !== observedRevision) {
            observedRevision = self.offerRevision
            continue
          }
          self.runState = "Idle"
          self.worker = undefined
          return
        }
      })
    )
  }

  protected finishRequestedTermination(): Effect.Effect<void> {
    return Effect.suspend(() => {
      if (this.lifecycle !== "TerminationRequested") {
        return Effect.void
      }
      const requested = this.termination
      if (requested === undefined) {
        return this.awaitCompletion()
      }
      const snapshot = this.terminationSnapshot ?? this.reserveTermination(requested)
      if (snapshot === undefined) {
        return this.awaitCompletion()
      }
      // One caller finishes the process; any other awaits its completion.
      this.termination = undefined
      const exit = requested._tag === "Stopped"
        ? Exit.void
        : requested._tag === "Done"
        ? Exit.succeed(requested.output)
        : Exit.failCause(requested.cause)
      const completion: CompiledCompletion = requested._tag === "Stopped"
        ? CompiledStoppedCompletion
        : requested._tag === "Done"
        ? Effect.succeed(requested.output)
        : Effect.failCause(requested.cause)
      const notifyOutcome = this.options.onOutcome === undefined ||
          (requested._tag === "Stopped" && this.options.skipStoppedOutcome === true)
        ? Effect.void
        : Effect.suspend(() => this.options.onOutcome!(classifyOutcome(snapshot)!)).pipe(
          Effect.exit,
          Effect.asVoid
        )
      const inspector = this.inspector
      const subject = this.inspectionSubject
      const closeEmissionsAndInspect = inspector === undefined || subject === undefined
        ? this.closeEmissions()
        : this.closeEmissions().pipe(
          Effect.andThen(Effect.sync(() =>
            inspector.publishUnsafe(
              this.programInvocation === undefined
                ? { _tag: "Terminated", subject, snapshot }
                : {
                  _tag: "ProgramInvocationStopped",
                  subject: this.programInvocation.owner,
                  invocation: this.programInvocation,
                  exit: snapshot.status === "stopped" ? Exit.interrupt() : exit
                }
            )
          ))
        )
      return Effect.uninterruptible(
        Effect.sync(() => {
          this.closeMailbox()
        }).pipe(
          Effect.andThen(this.childRuntime.close(exit)),
          Effect.andThen(this.setAndPublishSnapshot(snapshot)),
          Effect.andThen(closeEmissionsAndInspect),
          Effect.andThen(Effect.sync(() => {
            if (requested._tag === "Failure") {
              failAcknowledgedMessage(this.inFlightMessage, requested.cause)
            } else {
              stopAcknowledgedMessage(this.inFlightMessage)
            }
            this.inFlightMessage = undefined
          })),
          Effect.andThen(notifyOutcome),
          Effect.andThen(this.options.onStop ?? Effect.void),
          Effect.andThen(
            this.options.inspectionRoot === true && this.inspector !== undefined
              ? this.inspector.close
              : Effect.void
          ),
          Effect.andThen(Effect.sync(() => {
            this.options.onStopSync?.(this)
            this.runState = "Idle"
            this.worker = undefined
            this.interruptRequested = false
            if (this.compiledContext !== undefined) {
              this.compiledContext.executionState = undefined
            }
            this.completion = completion
            this.lifecycle = "Completed"
            if (this.waiter !== undefined) {
              Deferred.doneUnsafe(this.waiter, this.resolveCompletion(completion))
              this.waiter = undefined
            }
          }))
        )
      )
    })
  }

  private publishSnapshot(
    snapshot: VersionedSnapshot<unknown, unknown, unknown>
  ): Effect.Effect<VersionedSnapshot<unknown, unknown, unknown>> {
    const publish = snapshot.changes === undefined
      ? Effect.succeed(snapshot)
      : PubSub.publish(snapshot.changes, [snapshot] as const).pipe(Effect.as(snapshot))
    const current = snapshot.snapshot
    return this.options.onSnapshot === undefined || current.status !== "active"
      ? publish
      : publish.pipe(Effect.tap(() => notifyActiveSnapshot(this.options.onSnapshot!, current)))
  }

  private completeChanges(snapshot: VersionedSnapshot<unknown, unknown, unknown>): Effect.Effect<void> {
    return snapshot.changes === undefined
      ? Effect.void
      : PubSub.publish(snapshot.changes, Exit.succeed<void>(undefined)).pipe(Effect.asVoid)
  }

  private emitEvent(event: unknown): Effect.Effect<void> {
    const publish = this.externalEmissions !== undefined ?
      this.externalEmissions.emit(event) :
      Effect.suspend(() =>
        this.emissionsPubSub === undefined || this.emissionsPubSub === EmissionsClosed
          ? Effect.void
          : PubSub.publish(this.emissionsPubSub, event).pipe(Effect.asVoid)
      )
    const inspector = this.inspector
    const subject = this.inspectionSubject
    if (inspector === undefined || subject === undefined) return publish
    return publish.pipe(Effect.tap(() =>
      Effect.sync(() =>
        inspector.publishUnsafe({
          _tag: "Emitted",
          subject,
          emission: event,
          causedBy: this.causation()
        })
      )
    ))
  }

  shutdownEmissions(): Effect.Effect<void> {
    return this.closeEmissions()
  }

  private closeEmissions(): Effect.Effect<void> {
    if (this.externalEmissions !== undefined) return this.externalEmissions.close()
    const observed = this.emissionsPubSub
    this.emissionsPubSub = EmissionsClosed
    return observed === undefined || observed === EmissionsClosed ? Effect.void : PubSub.shutdown(observed)
  }

  private getOrCreateEmissions(): Effect.Effect<PubSub.PubSub<unknown> | undefined> {
    return Effect.suspend(() => {
      const observed = this.emissionsPubSub
      if (observed === EmissionsClosed) return Effect.succeed(undefined)
      if (observed !== undefined) return Effect.succeed(observed)
      return PubSub.unbounded<unknown>().pipe(
        Effect.flatMap((candidate) =>
          Effect.sync(() => {
            const latest = this.emissionsPubSub
            if (latest === EmissionsClosed) return [undefined, true] as const
            if (latest !== undefined) return [latest, true] as const
            this.emissionsPubSub = candidate
            return [candidate, false] as const
          }).pipe(
            Effect.flatMap(([selected, discard]) =>
              discard ? PubSub.shutdown(candidate).pipe(Effect.as(selected)) : Effect.succeed(selected)
            )
          )
        )
      )
    })
  }

  private emissionsStream(): Stream.Stream<unknown> {
    return Stream.unwrap(
      this.getOrCreateEmissions().pipe(
        Effect.map((emissions) => emissions === undefined ? Stream.empty : Stream.fromPubSub(emissions))
      )
    )
  }

  private setAndPublishSnapshot(snapshot: RuntimeSnapshot<unknown, unknown, unknown>): Effect.Effect<void> {
    return Effect.suspend(() => {
      this.flushPendingChanges()
      const versioned = {
        revision: this.current.revision + 1,
        snapshot,
        terminalizing: true,
        changes: this.current.changes
      }
      this.current = versioned
      this.notifySnapshotObservers()
      return this.publishSnapshot(versioned).pipe(
        Effect.flatMap((published) => this.completeChanges(published)),
        Effect.asVoid
      )
    })
  }

  protected setActiveState(state: unknown): Effect.Effect<void> {
    return Effect.suspend(() => this.commitActiveState(state) ?? Effect.void)
  }

  pollCompiledMessage(): Option.Option<ProcessMessage<unknown>> {
    const message = pollCompactMailbox(this.mailbox)
    if (Option.isSome(message)) {
      this.inFlightMessage = isAcknowledgedMessage(message.value) ? message.value : undefined
    }
    return message
  }

  beginCompiledMessage(message: ProcessMessage<unknown>): boolean {
    if (isAcknowledgedMessage(message)) {
      this.inFlightMessage = message
      return true
    }
    this.inFlightMessage = undefined
    return false
  }

  completeCompiledMessage(delivery: AcknowledgedDelivery<unknown>): void {
    succeedAcknowledgedMessage(this.inFlightMessage, delivery)
    this.inFlightMessage = undefined
  }

  compiledState(): unknown {
    return this.current.snapshot.state
  }

  commitCompiledState(state: unknown): Effect.Effect<void> | undefined {
    return this.commitActiveState(state, true)
  }

  protected commitActiveState(state: unknown, batchChanges = false): Effect.Effect<void> | undefined {
    const latest = this.current
    if (latest.terminalizing || latest.snapshot.status !== "active") {
      return undefined
    }
    const pendingChanges = latest.pendingChanges
    if (pendingChanges !== undefined) {
      latest.pendingChanges = undefined
    }
    const activeSnapshot = { status: "active" as const, state }
    const versioned = {
      revision: latest.revision + 1,
      snapshot: activeSnapshot,
      terminalizing: false,
      changes: latest.changes
    } as VersionedSnapshot<unknown, unknown, unknown>
    this.current = versioned
    if (versioned.changes !== undefined) {
      if (pendingChanges === undefined) {
        if (batchChanges) {
          versioned.pendingChanges = [versioned]
        } else {
          PubSub.publishUnsafe(versioned.changes, [versioned] as const)
        }
      } else {
        pendingChanges.push(versioned)
        if (batchChanges) {
          versioned.pendingChanges = pendingChanges
        } else {
          PubSub.publishUnsafe(versioned.changes, pendingChanges)
        }
      }
    }
    this.notifySnapshotObservers()
    return this.options.onSnapshot === undefined
      ? undefined
      : notifyActiveSnapshot(this.options.onSnapshot, activeSnapshot)
  }

  private notifySnapshotObservers(): void {
    if (this.snapshotObservers !== undefined) {
      for (const observer of this.snapshotObservers) {
        observer()
      }
    }
  }

  /**
   * Publishes the changes committed by consecutive synchronous drains once the
   * sender yields, so a burst of sends reaches `changes` subscribers together,
   * as `Queue` releases its takers. Any earlier flush leaves nothing to publish.
   */
  private scheduleChangesFlush(dispatcher: SchedulerDispatcher): void {
    if (this.changesFlushScheduled || this.current.pendingChanges === undefined) {
      return
    }
    this.changesFlushScheduled = true
    dispatcher.scheduleTask(() => {
      this.changesFlushScheduled = false
      this.flushPendingChanges()
    }, 0)
  }

  flushPendingChanges(): void {
    const current = this.current
    const pendingChanges = current?.pendingChanges
    if (pendingChanges === undefined || current.changes === undefined) {
      return
    }
    current.pendingChanges = undefined
    PubSub.publishUnsafe(current.changes, pendingChanges)
  }

  protected updateState<E, R>(
    f: (state: unknown) => Effect.Effect<unknown, E, R>
  ): Effect.Effect<void, E, R> {
    return Effect.suspend(() => {
      const observed = this.current
      if (observed.terminalizing || observed.snapshot.status !== "active") {
        return Effect.void
      }
      return f(observed.snapshot.state).pipe(
        Effect.flatMap((state) => {
          const latest = this.current
          return latest.terminalizing || latest.revision !== observed.revision
            ? Effect.void
            : this.setActiveState(state)
        })
      )
    })
  }

  private getOrCreateChanges(): Effect.Effect<
    PubSub.PubSub<Take.Take<VersionedSnapshot<unknown, unknown, unknown>>> | undefined
  > {
    return Effect.suspend(() => {
      const observed = this.current
      if (observed.snapshot.status !== "active") {
        return Effect.succeed(undefined)
      }
      if (observed.changes !== undefined) {
        return Effect.succeed(observed.changes)
      }
      return PubSub.unbounded<Take.Take<VersionedSnapshot<unknown, unknown, unknown>>>({ replay: 1 }).pipe(
        Effect.flatMap((candidate) =>
          Effect.sync(() => {
            const latest = this.current
            if (latest.snapshot.status !== "active") {
              return [undefined, true] as const
            }
            if (latest.changes !== undefined) {
              return [latest.changes, true] as const
            }
            this.current = { ...latest, changes: candidate }
            return [candidate, false] as const
          }).pipe(
            Effect.flatMap(([changes, discard]) =>
              discard ? PubSub.shutdown(candidate).pipe(Effect.as(changes)) : Effect.succeed(changes)
            )
          )
        )
      )
    })
  }

  private changesStream(): Stream.Stream<RuntimeSnapshot<unknown, unknown, unknown>> {
    const self = this
    return Stream.unwrap(
      Effect.gen(function*() {
        const changes = yield* self.getOrCreateChanges()
        if (changes === undefined) {
          return Stream.succeed(self.current.snapshot)
        }
        const subscription = yield* PubSub.subscribe(changes)
        const captured = self.current
        if (captured.snapshot.status !== "active") {
          return Stream.succeed(captured.snapshot)
        }
        return Stream.succeed(captured.snapshot).pipe(
          Stream.concat(
            Stream.fromChannel(Channel.fromEffectTake(PubSub.take(subscription))).pipe(
              Stream.filter((next) => next.revision > captured.revision),
              Stream.map((next) => next.snapshot)
            )
          )
        )
      })
    )
  }
}

/** A machine: its compiled execution drains its mailbox. */
class MachineProcess extends LocalProcess {
  constructor(
    logic: ProcessLogic<any, any, any, any, any, any>,
    options: StartInternalOptions,
    services: Context.Context<any>,
    sessionId: string
  ) {
    super(logic, options, services, sessionId)
  }

  protected override get childless(): boolean {
    return this.execution.childless
  }

  [acknowledgedSend](
    event: unknown
  ): Effect.Effect<AcknowledgedDelivery<unknown>, unknown | StoppedError> {
    return Effect.suspend(() => {
      if (this.mailbox.closed || this.lifecycle !== "Active") return Effect.fail(new StoppedError())
      const decoded = decodeSent(this.decodeEvent, event)
      return decoded._tag === "Rejected"
        ? Effect.fail(decoded.error)
        : this.sendAcknowledgedEffect(decoded.event, event)
    })
  }

  protected get initializedRunState(): CompiledRunState {
    return "Idle"
  }

  protected makeChildRuntime(): ChildRuntime {
    return makeChildRuntimeSync(
      this.address,
      this.options.runtime,
      this.services,
      (event) => this.sendAcknowledgedEffect(decodeDelivered(this.decodeEvent, event), sentOf(event))
    )
  }

  protected prepareRun(initialized: object): void {
    if (this.execution.drain._tag === "Process") {
      this.processContext = {
        ...this.processScope,
        receive: Effect.never,
        poll: Effect.sync(() => Option.map(pollCompactMailbox(this.mailbox), messageEvent)),
        receiveMessage: Effect.never,
        pollMessage: Effect.sync(() => this.pollCompiledMessage()),
        completeMessage: (delivery) => this.completeCompiledMessage(delivery),
        state: Effect.sync(() => this.current.snapshot.state),
        setState: (state: unknown) => this.setActiveState(state),
        updateState: (f) => this.updateState(f)
      }
    } else {
      this.prepareCompiledContext(initialized)
    }
  }

  protected run(): Effect.Effect<void, never, any> {
    this.runState = "Draining"
    return this.drainRuntime()
  }
}

/**
 * Logic other than a machine, run as a resident program: it starts in the
 * turn of its starter, receives from the mailbox, and its exit ends the
 * process. Its state is updated one change at a time.
 */
class LogicProcess extends LocalProcess {
  // A resident program runs from the end of its startup until it exits, so
  // the process never rests idle and every send only enqueues.
  protected get initializedRunState(): CompiledRunState {
    return "Initializing"
  }
  protected override readonly mailbox: ProcessMailbox<unknown> = makeProcessMailbox()
  private updates: Semaphore.Semaphore | undefined

  protected makeChildRuntime(): ChildRuntime {
    return makeChildRuntimeSync(this.address, this.options.runtime)
  }

  protected override enqueue(message: ProcessMessage<unknown>): void {
    offerProcessMailbox(this.mailbox, message)
  }

  protected override closeMailbox(): void {
    closeProcessMailbox(this.mailbox)
  }

  /**
   * Initialization finishes constructing a state before a stopped snapshot can
   * be published, so a stop requested there is recorded and returns. Once
   * running, the process that stops itself never continues: the program is
   * interrupted, and the caller waits until it is.
   */
  override stopFromProcess(): Effect.Effect<void> {
    const request = this.requestTermination({ _tag: "Stopped" }).pipe(Effect.asVoid)
    return this.runState === "Initializing"
      ? request
      : request.pipe(
        Effect.andThen(Effect.forkDetach(this.settleRequestedTermination())),
        Effect.andThen(Effect.never)
      )
  }

  protected prepareRun(): void {
    const inspected = this.inspector !== undefined
    const receive = receiveProcessMailbox(this.mailbox)
    const poll = Effect.sync(() => pollCompactMailbox(this.mailbox))
    this.processContext = {
      ...this.processScope,
      receive: inspected
        ? Effect.map(receive, (message) => messageEvent(this.inFlightMessage = message))
        : Effect.map(receive, messageEvent),
      poll: inspected
        ? Effect.map(poll, (message) => {
          if (Option.isSome(message)) this.inFlightMessage = message.value
          return Option.map(message, messageEvent)
        })
        : Effect.map(poll, Option.map(messageEvent)),
      state: Effect.sync(() => this.current.snapshot.state),
      setState: (state: unknown) => this.serialized(Effect.suspend(() => this.changeState(state))),
      updateState: (f) =>
        this.serialized(Effect.suspend(() => {
          const observed = this.current
          if (observed.terminalizing || observed.snapshot.status !== "active") return Effect.void
          return Effect.flatMap(f(observed.snapshot.state), (state) => this.changeState(state))
        }))
    }
  }

  /** Changes of state wait for an update in progress, as one change at a time. */
  private serialized<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return (this.updates ??= Semaphore.makeUnsafe(1)).withPermits(1)(effect)
  }

  /** Commits a state, reported as a change of state of logic that is not a machine. */
  private changeState(state: unknown): Effect.Effect<void> {
    const before = this.current
    const published = this.commitActiveState(state)
    const inspector = this.inspector
    if (
      inspector !== undefined && this.current !== before && this.logic.inspection?.kind !== "Machine"
    ) {
      const message = this.inFlightMessage
      inspector.publishUnsafe({
        _tag: "StateChanged",
        subject: this.inspectionSubject!,
        before: before.snapshot.state,
        after: state,
        causedByDeliveryId: message !== undefined && isAcknowledgedMessage(message)
          ? message.inspection?.deliveryId
          : undefined
      })
    }
    return published ?? Effect.void
  }

  protected run(): Effect.Effect<void, never, any> {
    return Effect.suspend(() => {
      if (this.lifecycle !== "Active") return this.finishRequestedTermination()
      this.runState = "Draining"
      const program = Effect.uninterruptibleMask((restore) =>
        restore(Effect.suspend(() => this.logic.run(this.processContext!))).pipe(
          Effect.exit,
          Effect.flatMap((exit) => {
            this.requestTerminationSync(
              Exit.isFailure(exit) ? { _tag: "Failure", cause: exit.cause } : { _tag: "Done", output: exit.value }
            )
            return this.finishRequestedTermination()
          })
        )
      )
      // The program starts in the caller's turn and runs until it first
      // suspends, so a process started while an event is processed begins its
      // work before that event's sender continues.
      const fork = this.options.detached === true
        ? Effect.forkDetach(program, { startImmediately: true })
        : Effect.forkChild(program, { startImmediately: true })
      return Effect.flatMap(fork, (fiber) =>
        Effect.sync(() => {
          if (fiber.pollUnsafe() === undefined) this.worker = fiber
        }))
    })
  }
}

class CompiledProcessContextImpl implements CompiledProcessContext<unknown, unknown> {
  executionState: unknown

  constructor(
    readonly scope: ProcessInitialContext<unknown>,
    readonly ownedChildren: OwnedChildRuntime,
    private readonly process: LocalProcess
  ) {}

  poll(): Option.Option<unknown> {
    return Option.map(this.process.pollCompiledMessage(), messageEvent)
  }

  pollMessage(): Option.Option<ProcessMessage<unknown>> {
    return this.process.pollCompiledMessage()
  }

  beginMessage(message: ProcessMessage<unknown>): boolean {
    return this.process.beginCompiledMessage(message)
  }

  state(): unknown {
    return this.process.compiledState()
  }

  completeMessage(delivery: AcknowledgedDelivery<unknown>): void {
    this.process.completeCompiledMessage(delivery)
  }

  commit(state: unknown): Effect.Effect<void> | undefined {
    return this.process.commitCompiledState(state)
  }

  runAfterChanges<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    this.process.flushPendingChanges()
    return effect
  }
}

export const startCompactCompiledInternal: StartProcess = Effect.fnUntraced(function*(
  logic: ProcessLogic<any, any, any, any, any, any>,
  options: StartInternalOptions
) {
  const sessionId = options.sessionId ?? options.runtime.nextSessionIdSync()
  const services = yield* Effect.context<any>()
  const execution = logic.execution?._tag === "Compiled" ? logic.execution : undefined
  const process = logic.execution?._tag === "Compiled"
    ? new MachineProcess(logic, options, services, sessionId)
    : new LogicProcess(logic, options, services, sessionId)
  // A compiled initializer is synchronous by construction. Only startup
  // callbacks that themselves return Effects need the generic initialization
  // program; the compiled drain is still provided the complete service context.
  const initialize = execution?.initialSync !== undefined &&
      options.onReady === undefined && options.onSnapshot === undefined
    ? process.initializeCompiledSync()
    : process.initialize()
  return yield* initialize.pipe(
    Effect.onExit((exit) =>
      Exit.isFailure(exit)
        ? process.shutdownEmissions().pipe(
          Effect.andThen(
            options.inspectionRoot === true && options.runtime.inspection !== undefined
              ? options.runtime.inspection.close
              : Effect.void
          )
        )
        : Effect.void
    )
  )
}) as StartProcess

/** Preserves synchronous startup for owned compiled children. */
export const startCompiledSync: ProcessRuntime["startCompiledSync"] = (logic, options, services, sessionId) =>
  new MachineProcess(logic, options, services, sessionId).initializeCompiledSync()

type CompiledTermination =
  | { readonly _tag: "Stopped" }
  | { readonly _tag: "Done"; readonly output: unknown }
  | { readonly _tag: "Failure"; readonly cause: Cause.Cause<unknown> }

type CompiledInitialized = CompiledProcessInitial<unknown, unknown>

// Stopping is commonly used only for resource cleanup. Keep that path free of
// Error stack capture and materialize the typed join failure only if observed.
