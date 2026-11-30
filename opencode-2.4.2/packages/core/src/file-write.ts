export * as FileWrite from "./file-write.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import type { FileDiff } from "@opencode/schema/file-diff"
import { Bom } from "@opencode/util/bom"
import { Context, Effect, Layer } from "effect"
import { Environment } from "./environment/index.js"
import { FileAccess } from "./file-access.js"
import { FileMutation } from "./file-mutation.js"
import { Formatter } from "./formatter.js"
import { Permission } from "./permission.js"
import type { SessionErrors } from "./session/error.js"
import { fileDiff } from "./tool/plugin/file-diff.js"
import { studioEnabled } from "./studio.js"
import { studioEditRule } from "./permission/studio-rules.js"

export interface WriteInput {
  readonly path: string
  readonly content: string
}

export interface Written extends FileMutation.TextWriteResult {
  /** The file text after a formatter ran on it. */
  readonly formatted?: string
}

export interface Interface {
  /** Resolve a file to write and obtain external-directory approval. */
  readonly target: (
    file: string,
    context: FileAccess.Invocation,
  ) => Effect.Effect<FileAccess.Target, Environment.Failed | Permission.Error | SessionErrors.NotFoundError>
  /** Request edit approval for a resolved target, showing the change when it is known. */
  readonly authorize: (
    target: FileAccess.Target,
    context: FileAccess.Invocation,
    preview?: FileDiff.Info,
    reusable?: boolean,
  ) => Effect.Effect<void, Environment.Failed | Permission.Error | SessionErrors.NotFoundError>
  /** Write approved text, keeping an existing UTF-8 BOM, then format the file. */
  readonly commit: (
    target: FileAccess.Target,
    content: string,
    reviewed?: { readonly text: string; readonly bom: boolean },
  ) => Effect.Effect<Written, Environment.NotFound | Environment.WrongKind | Environment.Failed>
  /** Resolve, approve, write and format a whole file. */
  readonly write: (
    input: WriteInput,
    context: FileAccess.Invocation,
  ) => Effect.Effect<
    Written,
    Environment.NotFound | Environment.WrongKind | Environment.Failed | Permission.Error | SessionErrors.NotFoundError
  >
}

export class Service extends Context.Service<Service, Interface>()("@opencode/FileWrite") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const access = yield* FileAccess.Service
    const fileMutation = yield* FileMutation.Service
    const formatter = yield* Formatter.Service
    const permission = yield* Permission.Service

    const reviewedText = (target: FileAccess.Target) =>
      studioEnabled()
        ? FileMutation.readEditableText(target.environment.files, target.absolute).pipe(
            Effect.catchTag("Environment.NotFound", () => Effect.undefined),
            Effect.catchTag("FileMutation.InvalidUtf8Error", (cause) =>
              Effect.fail(new Environment.Failed({ path: target.resource, cause })),
            ),
          )
        : FileMutation.readOptionalText(target.environment.files, target.absolute)

    const target = Effect.fn("FileWrite.target")(function* (file: string, context: FileAccess.Invocation) {
      const target = yield* access.resolve({ path: file, kind: "file" })
      yield* access.authorizeExternal([target], context)
      return target
    })

    const authorize = Effect.fn("FileWrite.authorize")(function* (
      target: FileAccess.Target,
      context: FileAccess.Invocation,
      preview?: FileDiff.Info,
      reusable?: boolean,
    ) {
      if (studioEnabled() && preview && preview.patch.length > 256 * 1024)
        return yield* new Environment.Failed({ path: target.resource, cause: "The diff is too large to review in Studio." })
      yield* permission.assert({
        action: "edit",
        resources: [target.resource],
        studioRule: studioEnabled() && reusable ? studioEditRule("edit", target.resource) : undefined,
        save: [FileAccess.always(target)],
        metadata: preview ? { files: [preview], ...(studioEnabled() ? { diff: preview.patch } : {}) } : undefined,
        ...Permission.invocation(context),
      })
    })

    const commit = Effect.fn("FileWrite.commit")(function* (
      target: FileAccess.Target,
      content: string,
      reviewed?: { readonly text: string; readonly bom: boolean },
    ) {
      if (studioEnabled()) {
        const resolved = yield* access.resolve({ path: target.absolute, kind: "file" })
        const current = yield* reviewedText(resolved)
        if (resolved.absolute !== target.absolute || current?.text !== reviewed?.text || current?.bom !== reviewed?.bom)
          return yield* new Environment.Failed({ path: target.resource, cause: "File changed while waiting for approval." })
      }
      const written = yield* fileMutation.writeTextPreservingBom({ target, content })
      if (studioEnabled()) return written
      if (!(yield* formatter.file(target))) return written
      return {
        ...written,
        formatted: yield* FileMutation.syncTextBom(target.environment.files, target.absolute, written.bom),
      } satisfies Written
    })

    const write = Effect.fn("FileWrite.write")(function* (input: WriteInput, context: FileAccess.Invocation) {
      const resolved = yield* target(input.path, context)
      const current = yield* reviewedText(resolved)
      yield* authorize(
        resolved,
        context,
        fileDiff(resolved.resource, current?.text ?? "", Bom.split(input.content).text, current ? "modified" : "added"),
      )
      return yield* commit(resolved, input.content, current)
    })

    return Service.of({ target, authorize, commit, write })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FileAccess.node, FileMutation.node, Formatter.node, Permission.node],
})
