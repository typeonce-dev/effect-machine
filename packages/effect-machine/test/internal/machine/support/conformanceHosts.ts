/** Hosts of the conformance suite that need internals of the library. */
import type { LocalPlannerStrategy } from "../../../../src/internal/machine/process.js"
import type { Host } from "../../../conformance/support/host.js"
import { makeLocalHost } from "../../../conformance/support/hosts/local.js"
import { openWithRuntimeStrategy, resumeWithRuntimeStrategy } from "./strategyDifferential.js"

const localHost = (strategy: LocalPlannerStrategy, label: string): Host =>
  makeLocalHost({
    name: `LocalMachine (${label})`,
    start: (machine, ...input) => openWithRuntimeStrategy(machine, strategy, ...input),
    resume: (machine, snapshot) => resumeWithRuntimeStrategy(machine, snapshot, strategy)
  })

/** The reference of the suite. */
export const referencePlannerHost: Host = localHost("reference", "reference planner")

export const indexedPlannerHost: Host = localHost("indexed", "indexed planner")
