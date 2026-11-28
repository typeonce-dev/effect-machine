import { basename, dirname, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const ruleDescriptions = {
  ARCH001: "Public entrypoints may only expose public modules",
  ARCH002: "Public modules may only reach internals through their designated implementation seam",
  ARCH003: "Core internals may only refer back to Machine and LocalMachine through type-only imports",
  ARCH004: "The planner may not depend on process or runtime execution",
  ARCH005: "Machine semantic layers may only depend inward",
  ARCH006: "The runtime may not depend on machine semantics or process orchestration",
  ARCH007: "Production modules may not depend on testing internals",
  ARCH008: "Black-box tests may not depend on implementation internals",
  ARCH009: "Production runtime imports must be acyclic",
  ARCH011: "Internal directories may not use barrel modules",
  ARCH012: "Internal filenames must describe their responsibility without a machine prefix",
  ARCH013: "Public implementation bindings must declare their API signature",
  ARCH014: "The model and the Cluster host may not depend on the local runtime, directly or transitively",
  ARCH015: "Hosts may not decide invocation outcomes directly; only the step may"
}

const normalizePath = (path) => path.split(sep).join("/")

const projectPath = (rootDirectory, path) => normalizePath(relative(rootDirectory, path))

const isProjectSource = (path) =>
  path.startsWith("src/") || path.startsWith("test/") || path.startsWith("typetest/")

const isTypeOnlyImport = (node) => {
  const clause = node.importClause
  if (clause === undefined) return false
  if (clause.isTypeOnly) return true
  if (clause.name !== undefined) return false
  if (clause.namedBindings === undefined) return false
  if (ts.isNamespaceImport(clause.namedBindings)) return false
  return clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((element) => element.isTypeOnly)
}

const isTypeOnlyExport = (node) => {
  if (node.isTypeOnly) return true
  if (node.exportClause === undefined || !ts.isNamedExports(node.exportClause)) return false
  return node.exportClause.elements.length > 0 && node.exportClause.elements.every((element) => element.isTypeOnly)
}

const lineAndColumn = (sourceFile, node) => {
  const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile))
  return { line: location.line + 1, column: location.character + 1 }
}

const diagnostic = (rule, sourceFile, node, path, message) => ({
  rule,
  path,
  ...lineAndColumn(sourceFile, node),
  message
})

const compareDiagnostics = (left, right) =>
  left.path.localeCompare(right.path) ||
  left.line - right.line ||
  left.column - right.column ||
  left.rule.localeCompare(right.rule) ||
  left.message.localeCompare(right.message)

const resolveProjectModule = (specifier, sourceFile, compilerOptions, rootDirectory) => {
  const resolvedModule = ts.resolveModuleName(specifier, sourceFile.fileName, compilerOptions, ts.sys).resolvedModule
  if (resolvedModule === undefined) return undefined
  const path = projectPath(rootDirectory, resolvedModule.resolvedFileName)
  return isProjectSource(path) ? path : undefined
}

const collectEdges = (program, rootDirectory) => {
  const edges = []
  const compilerOptions = program.getCompilerOptions()

  for (const sourceFile of program.getSourceFiles()) {
    const source = projectPath(rootDirectory, sourceFile.fileName)
    if (!isProjectSource(source)) continue

    const addEdge = (moduleSpecifier, typeOnly, node) => {
      const target = resolveProjectModule(moduleSpecifier.text, sourceFile, compilerOptions, rootDirectory)
      if (target !== undefined) {
        edges.push({ source, target, typeOnly, sourceFile, node })
      }
    }

    const visit = (node) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        addEdge(node.moduleSpecifier, isTypeOnlyImport(node), node)
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined && ts.isStringLiteral(node.moduleSpecifier)) {
        addEdge(node.moduleSpecifier, isTypeOnlyExport(node), node)
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword &&
        node.arguments.length === 1 &&
        ts.isStringLiteral(node.arguments[0])
      ) {
        addEdge(node.arguments[0], false, node)
      } else if (
        ts.isImportTypeNode(node) &&
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      ) {
        addEdge(node.argument.literal, true, node)
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }

  return edges
}

const stronglyConnectedComponents = (nodes, adjacency) => {
  let nextIndex = 0
  const indices = new Map()
  const lowLinks = new Map()
  const stack = []
  const onStack = new Set()
  const components = []

  const connect = (node) => {
    const index = nextIndex++
    indices.set(node, index)
    lowLinks.set(node, index)
    stack.push(node)
    onStack.add(node)

    for (const target of adjacency.get(node) ?? []) {
      if (!indices.has(target)) {
        connect(target)
        lowLinks.set(node, Math.min(lowLinks.get(node), lowLinks.get(target)))
      } else if (onStack.has(target)) {
        lowLinks.set(node, Math.min(lowLinks.get(node), indices.get(target)))
      }
    }

    if (lowLinks.get(node) !== indices.get(node)) return
    const component = []
    while (stack.length > 0) {
      const current = stack.pop()
      onStack.delete(current)
      component.push(current)
      if (current === node) break
    }
    components.push(component)
  }

  for (const node of nodes) {
    if (!indices.has(node)) connect(node)
  }
  return components
}

const collectCycleDiagnostics = (program, rootDirectory, runtimeEdges) => {
  const sourceFiles = new Map()
  for (const sourceFile of program.getSourceFiles()) {
    const path = projectPath(rootDirectory, sourceFile.fileName)
    if (path.startsWith("src/")) sourceFiles.set(path, sourceFile)
  }
  const nodes = new Set(sourceFiles.keys())
  const adjacency = new Map()
  for (const edge of runtimeEdges) {
    if (!edge.source.startsWith("src/") || !edge.target.startsWith("src/")) continue
    const targets = adjacency.get(edge.source) ?? new Set()
    targets.add(edge.target)
    adjacency.set(edge.source, targets)
  }

  const diagnostics = []
  for (const component of stronglyConnectedComponents(nodes, adjacency)) {
    const selfCycle = component.length === 1 && adjacency.get(component[0])?.has(component[0]) === true
    if (component.length < 2 && !selfCycle) continue
    const paths = [...component].sort()
    const source = paths[0]
    const sourceFile = sourceFiles.get(source)
    diagnostics.push({
      rule: "ARCH009",
      path: source,
      line: 1,
      column: 1,
      message: `Runtime import cycle: ${paths.join(" -> ")}`,
      sourceFile
    })
  }
  return diagnostics
}

// Type-only edges count, because the model may not name a local runtime type
// either. Independent modules end the search: each reports its own edges, so one
// violation is reported once, where it enters.
const findLocalRuntimePath = (edges, source, localRuntimeModules, isIndependent) => {
  const adjacency = new Map()
  for (const edge of edges) {
    if (!edge.source.startsWith("src/") || !edge.target.startsWith("src/")) continue
    const next = adjacency.get(edge.source) ?? []
    next.push(edge.target)
    adjacency.set(edge.source, next)
  }
  const queue = [[source]]
  const visited = new Set([source])
  while (queue.length > 0) {
    const path = queue.shift()
    const last = path[path.length - 1]
    if (localRuntimeModules.has(last)) return path
    if (isIndependent(last)) continue
    for (const next of adjacency.get(last) ?? []) {
      if (visited.has(next)) continue
      visited.add(next)
      queue.push([...path, next])
    }
  }
  return undefined
}

const readProject = (rootDirectory, tsconfigPath) => {
  const configPath = resolve(rootDirectory, tsconfigPath)
  const configFile = ts.readConfigFile(configPath, ts.sys.readFile)
  if (configFile.error !== undefined) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"))
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, dirname(configPath), undefined, configPath)
  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"))
  }
  const architectureFiles = ts.sys.readDirectory(
    rootDirectory,
    [".ts"],
    ["**/dist/**", "**/node_modules/**", "**/references/**"],
    ["src/**/*.ts", "test/**/*.ts", "typetest/**/*.ts"]
  )
  return ts.createProgram({
    rootNames: [...new Set([...parsed.fileNames, ...architectureFiles])],
    options: parsed.options
  })
}

export const checkArchitecture = ({
  rootDirectory = process.cwd(),
  tsconfigPath = "tsconfig.json"
} = {}) => {
  const root = resolve(rootDirectory)
  const program = readProject(root, tsconfigPath)
  const edges = collectEdges(program, root)
  const runtimeEdges = edges.filter((edge) => !edge.typeOnly)
  const runtimeModules = new Set([
    "src/internal/machine/runtime.ts",
    "src/internal/machine/runtimeProtocol.ts",
    "src/internal/machine/runtimeCompiled.ts"
  ])
  const hostNeutralModules = new Set([
    "src/internal/machine/invocationChanges.ts",
    "src/internal/machine/invocationOutcome.ts",
    "src/internal/machine/invocationResolution.ts",
    "src/internal/machine/step.ts"
  ])
  const localRuntimeModules = new Set([
    ...runtimeModules,
    "src/LocalMachine.ts",
    "src/internal/machine/childRegistry.ts",
    "src/internal/machine/commandRuntime.ts",
    "src/internal/machine/inspectionRuntime.ts",
    "src/internal/machine/stepHost.ts",
    "src/internal/machine/process.ts"
  ])
  // Hosts carry steps out and must never decide invocation outcomes directly.
  const hostModules = new Set([
    "src/internal/machine/stepHost.ts",
    "src/internal/machine/process.ts",
    "src/internal/machine/atom.ts",
    "src/internal/machine/cluster.ts",
    "src/internal/machine/clusterInstance.ts",
    "src/internal/machine/clusterWork.ts"
  ])
  // Hosts a local machine, so it depends on the local runtime by design.
  const atomHostModules = new Set(["src/internal/machine/atom.ts"])
  // Every other machine internal is independent of the local runtime, so a new
  // module is checked unless it is declared to belong to a host above.
  const isIndependent = (path) =>
    path === "src/Machine.ts" ||
    path.startsWith("src/unstable/cluster/") ||
    (path.startsWith("src/internal/machine/") && !localRuntimeModules.has(path) && !atomHostModules.has(path))
  const independentKind = (path) =>
    path.startsWith("src/unstable/cluster/") || basename(path).startsWith("cluster")
      ? "Cluster host module"
      : hostNeutralModules.has(path)
      ? "Host-neutral module"
      : "Model module"
  const diagnostics = []
  const entrypoints = new Set([
    "src/index.ts",
    "src/testing/index.ts",
    "src/unstable/cluster/index.ts",
    "src/unstable/reactivity/index.ts"
  ])
  const implementationSeams = new Map([
    ["src/Machine.ts", new Set(["src/internal/machine/machine.ts"])],
    ["src/LocalMachine.ts", new Set(["src/internal/machine/process.ts"])],
    ["src/testing/MachineTest.ts", new Set([
      "check", "verification", "runtime", "arbitrary", "finiteModel", "referenceModel", "invariant",
      "runtimeInvariant", "exploration", "probe", "trace", "format"
    ].map((name) => `src/internal/testing/machine/${name}.ts`))],
    ["src/unstable/reactivity/AtomMachine.ts", new Set(["src/internal/machine/atom.ts"])],
    ["src/unstable/cluster/ClusterMachine.ts", new Set([
      "src/internal/machine/cluster.ts",
      "src/internal/machine/clusterProtocol.ts",
      "src/internal/machine/clusterStorageCheck.ts"
    ])],
    ["src/unstable/cluster/ClusterMachineProxy.ts", new Set([
      "src/internal/machine/clusterProxy.ts"
    ])],
    ["src/unstable/cluster/SqlMachineStorage.ts", new Set([
      "src/internal/machine/clusterSqlStorage.ts",
      "src/internal/machine/clusterProtocol.ts"
    ])]
  ])
  const forbiddenSemanticDependencies = new Map([
    ["src/internal/machine/topology.ts", new Set([
      "src/internal/machine/protocol.ts",
      "src/internal/machine/configuration.ts",
      "src/internal/machine/serialization.ts",
      "src/internal/machine/planner.ts",
      "src/internal/machine/command.ts",
      "src/internal/machine/executionPlan.ts",
      "src/internal/machine/stepHost.ts",
      "src/internal/machine/commandRuntime.ts",
      "src/internal/machine/process.ts",
      "src/internal/machine/runtime.ts"
    ])],
    ["src/internal/machine/protocol.ts", new Set([
      "src/internal/machine/configuration.ts",
      "src/internal/machine/serialization.ts",
      "src/internal/machine/planner.ts",
      "src/internal/machine/command.ts",
      "src/internal/machine/executionPlan.ts",
      "src/internal/machine/stepHost.ts",
      "src/internal/machine/commandRuntime.ts",
      "src/internal/machine/process.ts",
      "src/internal/machine/runtime.ts"
    ])],
    ["src/internal/machine/configuration.ts", new Set([
      "src/internal/machine/serialization.ts",
      "src/internal/machine/planner.ts",
      "src/internal/machine/command.ts",
      "src/internal/machine/executionPlan.ts",
      "src/internal/machine/stepHost.ts",
      "src/internal/machine/commandRuntime.ts",
      "src/internal/machine/process.ts",
      "src/internal/machine/runtime.ts"
    ])],
    ["src/internal/machine/serialization.ts", new Set([
      "src/internal/machine/planner.ts",
      "src/internal/machine/command.ts",
      "src/internal/machine/executionPlan.ts",
      "src/internal/machine/stepHost.ts",
      "src/internal/machine/commandRuntime.ts",
      "src/internal/machine/process.ts",
      "src/internal/machine/runtime.ts"
    ])],
    ["src/internal/machine/command.ts", new Set([
      "src/internal/machine/executionPlan.ts",
      "src/internal/machine/stepHost.ts",
      "src/internal/machine/commandRuntime.ts",
      "src/internal/machine/process.ts",
      "src/internal/machine/runtime.ts"
    ])],
    ["src/internal/machine/planner.ts", new Set([
      "src/internal/machine/serialization.ts",
      "src/internal/machine/executionPlan.ts",
      "src/internal/machine/stepHost.ts",
      "src/internal/machine/commandRuntime.ts",
      "src/internal/machine/process.ts",
      "src/internal/machine/runtime.ts"
    ])],
    ["src/internal/machine/executionPlan.ts", new Set([
      "src/internal/machine/serialization.ts",
      "src/internal/machine/stepHost.ts",
      "src/internal/machine/commandRuntime.ts",
      "src/internal/machine/process.ts",
      "src/internal/machine/runtime.ts"
    ])]
  ])

  for (const forbidden of forbiddenSemanticDependencies.values()) {
    if (forbidden.has("src/internal/machine/runtime.ts")) {
      for (const module of runtimeModules) forbidden.add(module)
    }
    if (forbidden.has("src/internal/machine/stepHost.ts")) {
      for (const module of hostNeutralModules) forbidden.add(module)
    }
  }

  for (const edge of edges) {
    if (isIndependent(edge.source)) {
      const path = findLocalRuntimePath(edges, edge.target, localRuntimeModules, isIndependent)
      if (path !== undefined) {
        diagnostics.push(diagnostic(
          "ARCH014",
          edge.sourceFile,
          edge.node,
          edge.source,
          `${independentKind(edge.source)} depends on the local runtime through ${path.join(" -> ")}`
        ))
      }
    }
    if (entrypoints.has(edge.source) && edge.target.includes("/internal/")) {
      diagnostics.push(diagnostic(
        "ARCH001",
        edge.sourceFile,
        edge.node,
        edge.source,
        `Public entrypoint imports internal module ${edge.target}`
      ))
    }
    const implementationSeam = implementationSeams.get(edge.source)
    if (
      implementationSeam !== undefined &&
      !edge.typeOnly &&
      edge.target.includes("/internal/") &&
      !implementationSeam.has(edge.target)
    ) {
      diagnostics.push(diagnostic(
        "ARCH002",
        edge.sourceFile,
        edge.node,
        edge.source,
        `Public module bypasses its implementation seam through ${edge.target}`
      ))
    }
    if (
      edge.source.startsWith("src/internal/machine/") &&
      (edge.target === "src/Machine.ts" || edge.target === "src/LocalMachine.ts") &&
      !edge.typeOnly
    ) {
      diagnostics.push(diagnostic(
        "ARCH003",
        edge.sourceFile,
        edge.node,
        edge.source,
        `Core internal back-reference to ${basename(edge.target, ".ts")} must be type-only`
      ))
    }
    if (
      edge.source === "src/internal/machine/planner.ts" &&
      !edge.typeOnly &&
      [
        "src/internal/machine/commandRuntime.ts",
        "src/internal/machine/executionPlan.ts",
        "src/internal/machine/stepHost.ts",
        "src/internal/machine/process.ts",
        ...runtimeModules
      ].includes(edge.target)
    ) {
      diagnostics.push(diagnostic(
        "ARCH004",
        edge.sourceFile,
        edge.node,
        edge.source,
        `Planner has a runtime dependency on ${edge.target}`
      ))
    }
    if (forbiddenSemanticDependencies.get(edge.source)?.has(edge.target)) {
      diagnostics.push(diagnostic(
        "ARCH005",
        edge.sourceFile,
        edge.node,
        edge.source,
        `Semantic layer depends outward on ${edge.target}`
      ))
    }
    if (
      runtimeModules.has(edge.source) &&
      [
        "src/internal/machine/configuration.ts",
        "src/internal/machine/executionPlan.ts",
        "src/internal/machine/stepHost.ts",
        "src/internal/machine/invocationOutcome.ts",
        "src/internal/machine/invocationResolution.ts",
        "src/internal/machine/planner.ts",
        "src/internal/machine/process.ts"
      ].includes(edge.target)
    ) {
      diagnostics.push(diagnostic(
        "ARCH006",
        edge.sourceFile,
        edge.node,
        edge.source,
        `Runtime depends on higher-level module ${edge.target}`
      ))
    }
    if (
      hostModules.has(edge.source) &&
      edge.target === "src/internal/machine/invocationOutcome.ts"
    ) {
      diagnostics.push(diagnostic(
        "ARCH015",
        edge.sourceFile,
        edge.node,
        edge.source,
        `Host module depends on invocation outcome decisions in ${edge.target}`
      ))
    }
    if (
      edge.source.startsWith("src/") &&
      !edge.source.startsWith("src/testing/") &&
      !edge.source.startsWith("src/internal/testing/") &&
      edge.target.startsWith("src/internal/testing/")
    ) {
      diagnostics.push(diagnostic(
        "ARCH007",
        edge.sourceFile,
        edge.node,
        edge.source,
        `Production module imports testing internal ${edge.target}`
      ))
    }
    if (
      (edge.source.startsWith("test/") || edge.source.startsWith("typetest/")) &&
      !edge.source.startsWith("test/internal/") &&
      edge.target.startsWith("src/internal/")
    ) {
      diagnostics.push(diagnostic(
        "ARCH008",
        edge.sourceFile,
        edge.node,
        edge.source,
        `Black-box test imports implementation internal ${edge.target}`
      ))
    }
  }

  for (const sourceFile of program.getSourceFiles()) {
    const path = projectPath(root, sourceFile.fileName)
    const implementationSeam = implementationSeams.get(path)
    if (implementationSeam !== undefined) {
      const implementationNamespaces = new Set()
      const implementationValues = new Set()
      for (const statement of sourceFile.statements) {
        if (
          !ts.isImportDeclaration(statement) ||
          statement.importClause === undefined ||
          statement.importClause.isTypeOnly ||
          !ts.isStringLiteral(statement.moduleSpecifier) ||
          !implementationSeam.has(resolveProjectModule(
              statement.moduleSpecifier.text,
              sourceFile,
              program.getCompilerOptions(),
              root
            ))
        ) continue
        if (statement.importClause.name !== undefined) {
          implementationValues.add(statement.importClause.name.text)
        }
        const bindings = statement.importClause.namedBindings
        if (bindings === undefined) continue
        if (ts.isNamespaceImport(bindings)) {
          implementationNamespaces.add(bindings.name.text)
        } else {
          for (const element of bindings.elements) {
            if (!element.isTypeOnly) implementationValues.add(element.name.text)
          }
        }
      }
      for (const statement of sourceFile.statements) {
        if (
          !ts.isVariableStatement(statement) ||
          !statement.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)
        ) continue
        for (const declaration of statement.declarationList.declarations) {
          if (declaration.initializer === undefined) continue
          const bindsImplementation =
            (ts.isPropertyAccessExpression(declaration.initializer) &&
              ts.isIdentifier(declaration.initializer.expression) &&
              implementationNamespaces.has(declaration.initializer.expression.text)) ||
            (ts.isIdentifier(declaration.initializer) && implementationValues.has(declaration.initializer.text))
          if (!bindsImplementation) continue
          if (declaration.type === undefined) {
            diagnostics.push(diagnostic(
              "ARCH013",
              sourceFile,
              declaration,
              path,
              "Public implementation binding relies on an inferred internal signature"
            ))
          }
        }
      }
    }
    if (!path.startsWith("src/internal/")) continue
    if (basename(path) === "index.ts") {
      diagnostics.push({
        rule: "ARCH011",
        path,
        line: 1,
        column: 1,
        message: "Internal barrel modules hide dependency direction"
      })
    }
    if (/^machine[A-Z]/.test(basename(path))) {
      diagnostics.push({
        rule: "ARCH012",
        path,
        line: 1,
        column: 1,
        message: "Internal filename repeats the machine domain prefix"
      })
    }
  }

  diagnostics.push(...collectCycleDiagnostics(program, root, runtimeEdges))
  return diagnostics.sort(compareDiagnostics)
}

export const formatArchitectureDiagnostics = (diagnostics) =>
  diagnostics.map((item) =>
    `${item.rule} ${item.path}:${item.line}:${item.column} ${item.message}\n` +
    `  ${ruleDescriptions[item.rule]}`
  ).join("\n")

const isMain = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isMain) {
  const diagnostics = checkArchitecture({ rootDirectory: process.argv[2] ?? process.cwd() })
  if (diagnostics.length > 0) {
    console.error(formatArchitectureDiagnostics(diagnostics))
    process.exitCode = 1
  } else {
    console.log("Architecture checks passed")
  }
}
