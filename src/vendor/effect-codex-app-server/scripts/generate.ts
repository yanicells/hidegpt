#!/usr/bin/env node
// Vendored from T3 Code (https://github.com/pingdotgg/t3code), packages/effect-codex-app-server
// at commit 8a14762c. Copyright (c) 2026 T3 Tools Inc. MIT License; see THIRD_PARTY_NOTICES.md.
// HideGPT changes are marked "HideGPT:".

import { pipe } from "effect/Function";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { make as makeJsonSchemaGenerator } from "@effect/openapi-generator/JsonSchemaGenerator";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
// HideGPT: pure helpers live in helpers.ts so tests can import them.
import {
  generatedFromVersion,
  type MethodEntry,
  parseNotificationEntries,
  parseRequestEntries,
  reachableSchemas,
  resolveResponseTypeName,
  resolveSchemaTypeName,
  selectAllowed,
  UNRESOLVED_RESPONSE,
  UNRESOLVED_RESPONSE_ENTRY,
  versionMismatch,
  withoutDescriptions,
} from "./helpers.ts";
import { EXTRA_SCHEMAS, PROTOCOL_ALLOWLIST } from "./allowlist.ts";

// HideGPT: generate from the installed Codex CLI (`codex app-server generate-json-schema`
// and `generate-ts`) instead of downloading a pinned upstream ref from GitHub, so the
// schemas always match the binary the app talks to.
const CODEX_BIN = process.env.CODEX_BIN ?? "codex";

// HideGPT: `--check` regenerates in memory and fails if any generated file differs from
// what is committed, without writing. It only runs the schema dumps above, which never
// start a thread, a turn or a model call.
const CHECK = process.argv.includes("--check");

interface GithubContentEntry {
  readonly name: string;
  readonly path: string;
  readonly download_url: string | null;
  readonly type: string;
}

const JsonSchemaDocument = Schema.StructWithRest(
  Schema.Struct({
    definitions: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
  [Schema.Record(Schema.String, Schema.Json)],
);
const decodeJsonSchemaDocument = Schema.decodeEffect(Schema.fromJsonString(JsonSchemaDocument));

interface GeneratedPaths {
  readonly generatedDir: string;
  readonly schemaOutputPath: string;
  readonly metaOutputPath: string;
  readonly namespacesOutputPath: string;
  readonly upstreamOutputPath: string;
}

interface JsonSchemaFile {
  readonly namespace?: string;
  readonly exportName: string;
  readonly fileName: string;
  readonly downloadUrl: string;
  readonly qualifiedName: string;
}

// HideGPT: an expected `--check` outcome (another CLI version, stale schemas), printed as one
// line with exit code 1 instead of a defect's stack.
class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {
  detail: Schema.String,
}) {}

class GeneratorError extends Schema.TaggedError<GeneratorError>()("GeneratorError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

const ManualSchemas: Record<string, Schema.Json> = {
  GetAuthStatusParams: {
    type: "object",
    title: "GetAuthStatusParams",
    properties: {
      includeToken: {
        anyOf: [{ type: "boolean" }, { type: "null" }],
      },
      refreshToken: {
        anyOf: [{ type: "boolean" }, { type: "null" }],
      },
    },
  },
  GetConversationSummaryParams: {
    title: "GetConversationSummaryParams",
    oneOf: [
      {
        type: "object",
        properties: {
          rolloutPath: { type: "string" },
        },
        required: ["rolloutPath"],
      },
      {
        type: "object",
        properties: {
          conversationId: { type: "string" },
        },
        required: ["conversationId"],
      },
    ],
  },
  GetConversationSummaryResponse: {
    type: "object",
    title: "GetConversationSummaryResponse",
    properties: {
      summary: {},
    },
    required: ["summary"],
  },
  GitDiffToRemoteParams: {
    type: "object",
    title: "GitDiffToRemoteParams",
    properties: {
      cwd: { type: "string" },
    },
    required: ["cwd"],
  },
  GitDiffToRemoteResponse: {
    type: "object",
    title: "GitDiffToRemoteResponse",
    properties: {
      sha: { type: "string" },
      diff: { type: "string" },
    },
    required: ["sha", "diff"],
  },
  GetAuthStatusResponse: {
    type: "object",
    title: "GetAuthStatusResponse",
    properties: {
      authMethod: {
        anyOf: [{}, { type: "null" }],
      },
      authToken: {
        anyOf: [{ type: "string" }, { type: "null" }],
      },
      requiresOpenaiAuth: {
        anyOf: [{ type: "boolean" }, { type: "null" }],
      },
    },
    required: ["authMethod", "authToken", "requiresOpenaiAuth"],
  },
};

// T3 Code only uses the plan for labels, so an unknown slug must not fail the whole
// `account/read` decode and take the provider down with it.
const DefinitionOverrides: Record<string, Schema.Json> = {
  PlanType: { type: "string" },
  // Newer custom Codex binaries emit partial answers before additional tools or text.
  MessagePhase: {
    description:
      'Classifies an assistant message as interim commentary or final answer text.\n\nProviders do not emit this consistently, so callers must treat `None` as "phase unknown" and keep compatibility behavior for legacy models.',
    oneOf: [
      {
        type: "string",
        enum: ["commentary"],
        description:
          "Mid-turn assistant text (for example preamble/progress narration).\n\nAdditional tool calls or assistant output may follow before turn completion.",
      },
      {
        type: "string",
        enum: ["partial_answer"],
        description: "Stable answer text that may be followed by more assistant output or tools.",
      },
      {
        type: "string",
        enum: ["final_answer"],
        description: "The assistant's terminal answer text for the current turn.",
      },
    ],
  },
};

// Codex sends error codes this ref does not list yet (e.g. `modelNotFound`). A closed enum
// fails the whole notification decode, which drops a failed `turn/completed` and leaves the turn running.
const OpenStringEnumDefinitions = new Set(["CodexErrorInfo"]);

function openStringEnum(schema: Schema.Json): Schema.Json {
  if (!isJsonSchemaNode(schema) || !Array.isArray(schema.oneOf)) return schema;
  return {
    ...schema,
    oneOf: schema.oneOf.map((variant: Schema.Json) =>
      isJsonSchemaNode(variant) && variant.type === "string" && Array.isArray(variant.enum)
        ? { type: "string" }
        : variant,
    ),
  };
}

const getGeneratedPaths = Effect.fn("getGeneratedPaths")(function* () {
  const path = yield* Path.Path;
  const generatedDir = path.join(import.meta.dirname, "..", "_generated");
  return {
    generatedDir,
    schemaOutputPath: path.join(generatedDir, "schema.gen.ts"),
    metaOutputPath: path.join(generatedDir, "meta.gen.ts"),
    namespacesOutputPath: path.join(generatedDir, "namespaces.gen.ts"),
    upstreamOutputPath: path.join(generatedDir, "upstream.gen.ts"),
  } satisfies GeneratedPaths;
});

const ensureGeneratedDir = Effect.fn("ensureGeneratedDir")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { generatedDir } = yield* getGeneratedPaths();
  yield* fs.makeDirectory(generatedDir, { recursive: true });
});

const readText = Effect.fn("readText")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(filePath)
    .pipe(
      Effect.mapError(
        (cause) => new GeneratorError({ detail: `Failed to read ${filePath}`, cause }),
      ),
    );
});

const runCodex = Effect.fn("runCodex")(function* (args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(ChildProcess.make(CODEX_BIN, args)).pipe(
    Effect.mapError(
      (cause) => new GeneratorError({ detail: `${CODEX_BIN} ${args.join(" ")} failed`, cause }),
    ),
  );
});

/** Lists one schema directory the way the GitHub contents API did, with local paths. */
const readDirectoryEntries = Effect.fn("readDirectoryEntries")(function* (
  root: string,
  relative: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = path.join(root, relative);
  const names = yield* fs.readDirectory(dir);
  const entries: Array<GithubContentEntry> = [];
  for (const name of names.toSorted()) {
    const info = yield* fs.stat(path.join(dir, name));
    entries.push({
      name,
      path: `codex-rs/app-server-protocol/schema/json/${relative ? `${relative}/` : ""}${name}`,
      download_url: path.join(dir, name),
      type: info.type === "File" ? "file" : "dir",
    });
  }
  return entries;
});

function collectSchemaEntries(
  chunk: string,
): ReadonlyArray<{ readonly name: string; readonly code: string }> {
  const lines = chunk
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("//"));
  const entries: Array<{ name: string; code: string }> = [];

  for (let index = 0; index < lines.length; index += 1) {
    const typeLine = lines[index];
    if (!typeLine?.startsWith("export type ")) {
      continue;
    }

    const constLine = lines[index + 1];
    if (!constLine?.startsWith("export const ")) {
      throw new Error(`Malformed generator output near: ${typeLine}`);
    }

    const match = /^export type ([A-Za-z0-9_]+)/.exec(typeLine);
    if (!match?.[1]) {
      throw new Error(`Could not extract schema name from: ${typeLine}`);
    }

    entries.push({
      name: match[1],
      code: `${typeLine}\n${constLine}`,
    });
    index += 1;
  }

  return entries;
}

function normalizeNullableTypes(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) {
    return value.map(normalizeNullableTypes);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  const normalizedEntries = Object.entries(value).map(([key, child]) => [
    key,
    normalizeNullableTypes(child),
  ]);
  const normalizedObject = Object.fromEntries(normalizedEntries) as Record<string, Schema.Json>;
  const typeValue = normalizedObject.type;

  if (!Array.isArray(typeValue)) {
    return normalizedObject;
  }

  const normalizedTypes = typeValue.filter((entry): entry is string => typeof entry === "string");
  if (normalizedTypes.length !== typeValue.length || !normalizedTypes.includes("null")) {
    return normalizedObject;
  }

  const nonNullTypes = normalizedTypes.filter((entry) => entry !== "null");
  if (nonNullTypes.length !== 1) {
    return normalizedObject;
  }
  const nonNullType = nonNullTypes[0]!;

  const nextObject: Record<string, Schema.Json> = {};
  for (const [key, child] of Object.entries(normalizedObject)) {
    if (key !== "type") {
      nextObject[key] = child;
    }
  }

  return {
    anyOf: [
      {
        ...nextObject,
        type: nonNullType,
      },
      { type: "null" },
    ],
  };
}

function stripNullDefaults(value: Schema.Json): Schema.Json {
  if (Array.isArray(value)) {
    return value.map(stripNullDefaults);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, child]) => !(key === "default" && child === null))
      .map(([key, child]) => [key, stripNullDefaults(child)]),
  ) as Schema.Json;
}

type JsonSchemaNode = { readonly [key: string]: Schema.Json };

function isJsonSchemaNode(value: Schema.Json | undefined): value is JsonSchemaNode {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Visit only schema positions so fields literally named properties stay untouched.
// Close Codex structs that omit additionalProperties; Effect otherwise imports open records.
// Fold shared fields into each object alternative because Effect cannot intersect them.
function adaptSchemaForEffect(value: Schema.Json): Schema.Json {
  if (!isJsonSchemaNode(value)) {
    return value;
  }
  const node: Record<string, Schema.Json> = { ...value };
  for (const key of ["items", "additionalProperties"]) {
    const child = node[key];
    if (isJsonSchemaNode(child)) node[key] = adaptSchemaForEffect(child);
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const child = node[key];
    if (Array.isArray(child)) node[key] = child.map(adaptSchemaForEffect);
  }
  for (const key of ["properties", "definitions"]) {
    const child = node[key];
    if (isJsonSchemaNode(child)) {
      node[key] = Object.fromEntries(
        Object.entries(child).map(([name, schema]) => [name, adaptSchemaForEffect(schema)]),
      );
    }
  }

  const { properties } = node;
  if (
    isJsonSchemaNode(properties) &&
    Object.keys(properties).length > 0 &&
    !("additionalProperties" in node)
  ) {
    node.additionalProperties = false;
  }

  // HideGPT: Codex 0.175 types an untagged union (`DynamicToolCallResponse`) as an `anyOf`
  // of objects plus a sibling `oneOf` that only names each branch's required key. Effect
  // cannot intersect the two. The branches are closed above, so they already exclude each
  // other; drop the `oneOf` hint.
  if (
    Array.isArray(node.anyOf) &&
    Array.isArray(node.oneOf) &&
    node.oneOf.every(
      (hint) =>
        isJsonSchemaNode(hint) &&
        Object.keys(hint).every((key) => key === "required" || key === "title"),
    )
  ) {
    delete node.oneOf;
  }

  const alternativesKey = "anyOf" in node ? "anyOf" : "oneOf";
  // HideGPT: Codex 0.166 nests an object union inside one alternative (`imageGeneration`
  // items carry either `fileId` or `result`). Splice those branches into this union so
  // the shared-field fold below still applies.
  const nested = node[alternativesKey];
  if (Array.isArray(nested)) {
    node[alternativesKey] = nested.flatMap((alternative) => {
      if (!isJsonSchemaNode(alternative) || isJsonSchemaNode(alternative.properties)) {
        return [alternative];
      }
      const inner = Array.isArray(alternative.anyOf)
        ? alternative.anyOf
        : Array.isArray(alternative.oneOf)
          ? alternative.oneOf
          : undefined;
      return inner?.every((branch) => isJsonSchemaNode(branch) && branch.type === "object")
        ? inner
        : [alternative];
    });
  }
  const alternatives = node[alternativesKey];
  if (
    !isJsonSchemaNode(properties) ||
    !Array.isArray(alternatives) ||
    !alternatives.every(
      (alternative) => isJsonSchemaNode(alternative) && alternative.type === "object",
    )
  ) {
    return node;
  }
  const {
    properties: _shared,
    required,
    type: _type,
    additionalProperties: _closed,
    ...rest
  } = node;
  const sharedRequired = Array.isArray(required) ? required : [];
  return {
    ...rest,
    [alternativesKey]: alternatives.map((alternative) => {
      const branch = alternative as JsonSchemaNode;
      const branchProperties = isJsonSchemaNode(branch.properties) ? branch.properties : {};
      const branchRequired = Array.isArray(branch.required) ? branch.required : [];
      return {
        ...branch,
        properties: { ...properties, ...branchProperties },
        required: [...new Set([...sharedRequired, ...branchRequired])],
      };
    }),
  };
}

function renderMethodConstants(constantName: string, entries: ReadonlyArray<MethodEntry>) {
  return [
    `export const ${constantName} = {`,
    ...entries.map(
      (entry) => `  ${JSON.stringify(entry.method)}: ${JSON.stringify(entry.method)},`,
    ),
    "} as const;",
    "",
  ].join("\n");
}

function renderTypeInterface(
  interfaceName: string,
  entries: ReadonlyArray<MethodEntry>,
  typeName: (entry: MethodEntry) => string,
) {
  return [
    `export interface ${interfaceName} {`,
    ...entries.map((entry) => `  readonly ${JSON.stringify(entry.method)}: ${typeName(entry)};`),
    "}",
    "",
  ].join("\n");
}

function renderSchemaMap(
  constantName: string,
  entries: ReadonlyArray<MethodEntry>,
  typeName: (entry: MethodEntry) => string,
) {
  return [
    `export const ${constantName} = {`,
    ...entries.map((entry) => {
      const schemaName = typeName(entry);
      return `  ${JSON.stringify(entry.method)}: ${
        schemaName === "undefined" ? "undefined" : `CodexSchema.${schemaName}`
      },`;
    }),
    "} as const;",
    "",
  ].join("\n");
}

function renderSchemaTypeReference(schemaName: string) {
  return schemaName === "undefined" ? "undefined" : `CodexSchema.${schemaName}`;
}

function exportNameForPath(filePath: string): string {
  const relative = filePath.replace(/^schema\/json\//, "").replace(/\.json$/, "");
  if (!relative.includes("/")) {
    return relative;
  }

  const [namespace, name] = relative.split("/", 2) as [string, string];
  const namespacePrefix = namespace
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((segment) => segment[0]!.toUpperCase() + segment.slice(1))
    .join("");
  return `${namespacePrefix}${name}`;
}

function buildJsonSchemaFiles(
  entries: ReadonlyArray<GithubContentEntry>,
): ReadonlyArray<JsonSchemaFile> {
  return entries
    .filter(
      (entry) =>
        entry.type === "file" &&
        entry.name.endsWith(".json") &&
        entry.download_url !== null &&
        !entry.name.startsWith("codex_app_server_protocol."),
    )
    .map((entry) => {
      const relative = entry.path.replace(/^codex-rs\/app-server-protocol\/schema\/json\//, "");
      const parts = relative.split("/");
      if (parts.length > 1) {
        return {
          namespace: parts[0]!,
          exportName: exportNameForPath(relative),
          fileName: entry.name,
          downloadUrl: entry.download_url!,
          qualifiedName: relative.replace(/\.json$/, ""),
        } satisfies JsonSchemaFile;
      }
      return {
        exportName: exportNameForPath(relative),
        fileName: entry.name,
        downloadUrl: entry.download_url!,
        qualifiedName: relative.replace(/\.json$/, ""),
      } satisfies JsonSchemaFile;
    });
}

function rewriteExternalRefs(
  value: Schema.Json,
  localDefinitionNames: ReadonlyMap<string, string>,
  currentNamespace: string | undefined,
  exportNameByQualifiedName: ReadonlyMap<string, string>,
): Schema.Json {
  if (Array.isArray(value)) {
    return value.map((entry) =>
      rewriteExternalRefs(entry, localDefinitionNames, currentNamespace, exportNameByQualifiedName),
    );
  }
  if (value === null || typeof value !== "object") {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => {
      if (key === "$ref" && typeof child === "string" && child.startsWith("#/definitions/")) {
        const definitionName = child.slice("#/definitions/".length);
        const localRewrite = localDefinitionNames.get(definitionName);
        if (localRewrite) {
          return [key, `#/components/schemas/${localRewrite}`];
        }

        const candidates = [
          ...(currentNamespace ? [`${currentNamespace}/${definitionName}`] : []),
          definitionName,
          definitionName.replace(/^v[12]\//, ""),
          definitionName.replace(/^serde_json\//, ""),
          `v2/${definitionName}`,
          `v1/${definitionName}`,
          `serde_json/${definitionName}`,
        ];

        const rewritten = candidates
          .map((candidate) => exportNameByQualifiedName.get(candidate))
          .find((candidate) => candidate !== undefined);

        if (!rewritten) {
          throw new Error(`Missing rewritten definition for ref: ${child}`);
        }

        return [key, `#/components/schemas/${rewritten}`];
      }

      return [
        key,
        rewriteExternalRefs(
          child,
          localDefinitionNames,
          currentNamespace,
          exportNameByQualifiedName,
        ),
      ];
    }),
  ) as Schema.Json;
}

const generateFiles = Effect.fn("generateFiles")(function* () {
  if (!CHECK) yield* ensureGeneratedDir();

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sourceRoot = yield* fs.makeTempDirectoryScoped({ prefix: "codex-app-server-schema-" });
  const jsonRoot = path.join(sourceRoot, "json");
  const tsRoot = path.join(sourceRoot, "typescript");
  const UPSTREAM_REF = (yield* runCodex(["--version"])).trim();
  const { metaOutputPath, namespacesOutputPath, schemaOutputPath, upstreamOutputPath } =
    yield* getGeneratedPaths();
  // HideGPT: a check against a different CLI fails on the version, before a newer protocol
  // can trip the generator.
  if (CHECK) {
    const committedMeta = yield* fs
      .readFileString(metaOutputPath)
      .pipe(Effect.orElseSucceed(() => ""));
    const mismatch = versionMismatch(generatedFromVersion(committedMeta), UPSTREAM_REF);
    if (mismatch) return yield* new CheckFailed({ detail: mismatch });
  }
  yield* runCodex(["app-server", "generate-json-schema", "--experimental", "--out", jsonRoot]);
  yield* runCodex(["app-server", "generate-ts", "--experimental", "--out", tsRoot]);
  const hasV1 = yield* fs.exists(path.join(jsonRoot, "v1"));

  const [rootJsonEntries, v1JsonEntries, v2JsonEntries] = yield* Effect.all([
    readDirectoryEntries(jsonRoot, ""),
    hasV1 ? readDirectoryEntries(jsonRoot, "v1") : Effect.succeed([]),
    readDirectoryEntries(jsonRoot, "v2"),
  ]);

  const jsonSchemaFiles = [
    ...buildJsonSchemaFiles(rootJsonEntries),
    ...buildJsonSchemaFiles(v1JsonEntries),
    ...buildJsonSchemaFiles(v2JsonEntries),
  ].toSorted((left, right) => left.exportName.localeCompare(right.exportName));

  const exportNameByQualifiedName = new Map(
    jsonSchemaFiles.map((file) => [file.qualifiedName, file.exportName]),
  );
  const aggregateSchemas: Record<string, Schema.Json> = {};

  for (const file of jsonSchemaFiles) {
    const raw = yield* readText(file.downloadUrl);
    const parsed = yield* decodeJsonSchemaDocument(raw);
    const localDefinitionNames = new Map(
      Object.keys(parsed.definitions ?? {}).map((definitionName) => [
        definitionName,
        `${file.exportName}__${definitionName.replace(/[^A-Za-z0-9]/g, "")}`,
      ]),
    );

    for (const [definitionName, definitionSchema] of Object.entries(parsed.definitions ?? {})) {
      aggregateSchemas[localDefinitionNames.get(definitionName)!] = pipe(
        rewriteExternalRefs(
          DefinitionOverrides[definitionName] ??
            (OpenStringEnumDefinitions.has(definitionName)
              ? openStringEnum(definitionSchema)
              : definitionSchema),
          localDefinitionNames,
          file.namespace,
          exportNameByQualifiedName,
        ),
        normalizeNullableTypes,
        stripNullDefaults,
      );
    }

    const topLevelSchema: Record<string, Schema.Json> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (key !== "definitions") {
        topLevelSchema[key] = value;
      }
    }

    aggregateSchemas[file.exportName] = pipe(
      rewriteExternalRefs(
        topLevelSchema,
        localDefinitionNames,
        file.namespace,
        exportNameByQualifiedName,
      ),
      normalizeNullableTypes,
      stripNullDefaults,
    );
  }

  for (const [name, schema] of Object.entries(ManualSchemas)) {
    if (!(name in aggregateSchemas)) {
      aggregateSchemas[name] = stripNullDefaults(normalizeNullableTypes(schema));
    }
  }

  const clientRequestRaw = yield* readText(path.join(tsRoot, "ClientRequest.ts"));
  const clientNotificationRaw = yield* readText(path.join(tsRoot, "ClientNotification.ts"));
  const serverRequestRaw = yield* readText(path.join(tsRoot, "ServerRequest.ts"));
  const serverNotificationRaw = yield* readText(path.join(tsRoot, "ServerNotification.ts"));

  const upstreamClientRequests = parseRequestEntries(clientRequestRaw);
  const upstreamClientNotifications = parseNotificationEntries(clientNotificationRaw);
  const upstreamServerRequests = parseRequestEntries(serverRequestRaw);
  const upstreamServerNotifications = parseNotificationEntries(serverNotificationRaw);

  // HideGPT: only the allowlisted methods (allowlist.ts), and below, only the schemas they reach.
  const { clientRequests, clientNotifications, serverRequests, serverNotifications } =
    PROTOCOL_ALLOWLIST;
  const clientRequestEntries = selectAllowed("client requests", upstreamClientRequests, clientRequests);
  const clientNotificationEntries = selectAllowed(
    "client notifications",
    upstreamClientNotifications,
    clientNotifications,
  );
  const serverRequestEntries = selectAllowed("server requests", upstreamServerRequests, serverRequests);
  const serverNotificationEntries = selectAllowed(
    "server notifications",
    upstreamServerNotifications,
    serverNotifications,
  );

  const aggregateSchemaNames = new Set(Object.keys(aggregateSchemas));
  const paramsSchema = (entry: MethodEntry) =>
    resolveSchemaTypeName(entry.paramsType ?? "undefined", aggregateSchemaNames);
  const roots = [
    ...EXTRA_SCHEMAS,
    ...[...clientRequestEntries, ...serverRequestEntries].flatMap((entry) => [
      paramsSchema(entry),
      resolveResponseTypeName(entry.method, entry.paramsType, aggregateSchemaNames),
    ]),
    ...[...clientNotificationEntries, ...serverNotificationEntries].map(paramsSchema),
  ].filter((name) => name !== "undefined" && name !== UNRESOLVED_RESPONSE);
  const emitted = reachableSchemas(roots, aggregateSchemas);
  const emittedSchemas: Record<string, Schema.Json> = {};

  const generator = makeJsonSchemaGenerator();
  for (const [name, schema] of Object.entries(aggregateSchemas).toSorted(([left], [right]) =>
    left.localeCompare(right),
  )) {
    if (!emitted.has(name)) continue;
    emittedSchemas[name] = adaptSchemaForEffect(withoutDescriptions(schema) as Schema.Json);
    generator.addSchema(name, emittedSchemas[name] as never);
  }

  const generatedEntries = new Map<string, string>();
  const output = generator.generate("openapi-3.1", emittedSchemas as never, false).trim();
  if (output.length > 0) {
    for (const entry of collectSchemaEntries(output)) {
      if (!generatedEntries.has(entry.name)) {
        generatedEntries.set(entry.name, entry.code);
      }
    }
  }

  const generatedSchemaNames = new Set(generatedEntries.keys());

  const prelude = [
    "// This file is generated by the effect-codex-app-server package. Do not edit manually.",
    "// Generator vendored from T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.); see THIRD_PARTY_NOTICES.md.",
    `// Generated from: ${UPSTREAM_REF}`,
    "",
  ];

  // HideGPT: methods whose response has no schema get `UnresolvedResponse` (any JSON).
  const unresolvedResponses = new Set<string>();
  const responseTypeName = (entry: MethodEntry) => {
    const name = resolveResponseTypeName(entry.method, entry.paramsType, generatedSchemaNames);
    if (name === UNRESOLVED_RESPONSE) unresolvedResponses.add(entry.method);
    return name;
  };

  const metaOutput = [
    ...prelude,
    'import * as CodexSchema from "./schema.gen.ts";',
    "",
    renderMethodConstants("CLIENT_REQUEST_METHODS", clientRequestEntries),
    renderMethodConstants("CLIENT_NOTIFICATION_METHODS", clientNotificationEntries),
    renderMethodConstants("SERVER_REQUEST_METHODS", serverRequestEntries),
    renderMethodConstants("SERVER_NOTIFICATION_METHODS", serverNotificationEntries),
    "export type ClientRequestMethod = keyof typeof CLIENT_REQUEST_METHODS;",
    "export type ClientNotificationMethod = keyof typeof CLIENT_NOTIFICATION_METHODS;",
    "export type ServerRequestMethod = keyof typeof SERVER_REQUEST_METHODS;",
    "export type ServerNotificationMethod = keyof typeof SERVER_NOTIFICATION_METHODS;",
    "",
    renderTypeInterface("ClientRequestParamsByMethod", clientRequestEntries, (entry) =>
      renderSchemaTypeReference(
        resolveSchemaTypeName(entry.paramsType ?? "undefined", generatedSchemaNames),
      ),
    ),
    renderTypeInterface("ClientRequestResponsesByMethod", clientRequestEntries, (entry) =>
      renderSchemaTypeReference(
        responseTypeName(entry),
      ),
    ),
    renderTypeInterface("ClientNotificationParamsByMethod", clientNotificationEntries, (entry) =>
      renderSchemaTypeReference(
        resolveSchemaTypeName(entry.paramsType ?? "undefined", generatedSchemaNames),
      ),
    ),
    renderTypeInterface("ServerRequestParamsByMethod", serverRequestEntries, (entry) =>
      renderSchemaTypeReference(
        resolveSchemaTypeName(entry.paramsType ?? "undefined", generatedSchemaNames),
      ),
    ),
    renderTypeInterface("ServerRequestResponsesByMethod", serverRequestEntries, (entry) =>
      renderSchemaTypeReference(
        responseTypeName(entry),
      ),
    ),
    renderTypeInterface("ServerNotificationParamsByMethod", serverNotificationEntries, (entry) =>
      renderSchemaTypeReference(
        resolveSchemaTypeName(entry.paramsType ?? "undefined", generatedSchemaNames),
      ),
    ),
    renderSchemaMap("CLIENT_REQUEST_PARAMS", clientRequestEntries, (entry) =>
      resolveSchemaTypeName(entry.paramsType ?? "undefined", generatedSchemaNames),
    ),
    renderSchemaMap("CLIENT_REQUEST_RESPONSES", clientRequestEntries, (entry) =>
      responseTypeName(entry),
    ),
    renderSchemaMap("CLIENT_NOTIFICATION_PARAMS", clientNotificationEntries, (entry) =>
      resolveSchemaTypeName(entry.paramsType ?? "undefined", generatedSchemaNames),
    ),
    renderSchemaMap("SERVER_REQUEST_PARAMS", serverRequestEntries, (entry) =>
      resolveSchemaTypeName(entry.paramsType ?? "undefined", generatedSchemaNames),
    ),
    renderSchemaMap("SERVER_REQUEST_RESPONSES", serverRequestEntries, (entry) =>
      responseTypeName(entry),
    ),
    renderSchemaMap("SERVER_NOTIFICATION_PARAMS", serverNotificationEntries, (entry) =>
      resolveSchemaTypeName(entry.paramsType ?? "undefined", generatedSchemaNames),
    ),
  ].join("\n");

  // HideGPT: emitted only when used, so a CLI with every response schema generates as before.
  if (unresolvedResponses.size > 0) {
    yield* Effect.logWarning(
      `No response schema for ${[...unresolvedResponses].join(", ")}; typed as ${UNRESOLVED_RESPONSE}.`,
    );
  }
  const schemaOutput = [
    ...prelude,
    'import * as Schema from "effect/Schema";',
    "",
    [
      ...generatedEntries.values(),
      ...(unresolvedResponses.size > 0 ? [UNRESOLVED_RESPONSE_ENTRY] : []),
    ].join("\n\n"),
    "",
  ].join("\n");

  const namespaceGroups = new Map<string, Array<JsonSchemaFile>>();
  for (const file of jsonSchemaFiles) {
    // HideGPT: `!emitted.has` skips the schemas the allowlist does not reach.
    if (!file.namespace || !emitted.has(file.exportName)) {
      continue;
    }
    const current = namespaceGroups.get(file.namespace) ?? [];
    current.push(file);
    namespaceGroups.set(file.namespace, current);
  }

  const namespacesOutput = [
    ...prelude,
    'import * as CodexSchema from "./schema.gen.ts";',
    "",
    ...[...namespaceGroups.entries()]
      .toSorted(([left], [right]) => left.localeCompare(right))
      .map(([namespace, files]) => {
        const constantName = namespace.replace(/[^A-Za-z0-9]/g, "");
        return [
          `export const ${constantName} = {`,
          ...files
            .toSorted((left, right) => left.fileName.localeCompare(right.fileName))
            .map(
              (file) =>
                `  ${JSON.stringify(file.fileName.replace(/\.json$/, ""))}: CodexSchema.${file.exportName},`,
            ),
          "} as const;",
          "",
        ].join("\n");
      }),
  ].join("\n");

  // HideGPT: every method the CLI publishes, allowlisted or not. Only allowlist.test.ts reads it,
  // to tell a method name in src/codex from any other string; the app never imports it.
  const upstreamMethods = [
    ...upstreamClientRequests,
    ...upstreamClientNotifications,
    ...upstreamServerRequests,
    ...upstreamServerNotifications,
  ].map((entry) => entry.method);
  const upstreamOutput = [
    ...prelude,
    "export const UPSTREAM_METHODS: ReadonlyArray<string> = [",
    ...[...new Set(upstreamMethods)].toSorted().map((method) => `  ${JSON.stringify(method)},`),
    "];",
    "",
  ].join("\n");

  const outputs: ReadonlyArray<readonly [string, string]> = [
    [schemaOutputPath, schemaOutput],
    [metaOutputPath, metaOutput],
    [namespacesOutputPath, namespacesOutput],
    [upstreamOutputPath, upstreamOutput],
  ];

  if (CHECK) {
    const drifted: Array<string> = [];
    for (const [filePath, expected] of outputs) {
      const current = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
      if (current !== expected) drifted.push(path.relative(process.cwd(), filePath));
    }
    if (drifted.length > 0) {
      return yield* new CheckFailed({
        detail: `Codex protocol schemas are stale for ${UPSTREAM_REF}: ${drifted.join(", ")}. Run \`pnpm protocol\`.`,
      });
    }
    yield* Effect.log(`Codex App Server schemas match ${UPSTREAM_REF}`);
    return;
  }

  for (const [filePath, contents] of outputs) yield* fs.writeFileString(filePath, contents);
  yield* Effect.log(`Generated Codex App Server schemas from ${UPSTREAM_REF}`);
});

generateFiles().pipe(
  // HideGPT: an expected `--check` failure prints one line, not a defect report.
  Effect.catchTag("CheckFailed", (failed) =>
    Effect.sync(() => {
      console.error(failed.detail);
      process.exitCode = 1;
    }),
  ),
  Effect.scoped,
  Effect.provide(
    Layer.mergeAll(
      Logger.layer([Logger.consolePretty()]),
      NodeServices.layer,
    ),
  ),
  NodeRuntime.runMain,
);
