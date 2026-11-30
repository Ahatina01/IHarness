import { Option, Schema } from "effect"
import { For, Show } from "solid-js"
import type { PermissionRequest } from "@opencode/client/promise"
import { Button } from "@opencode/ui/button"
import { DockPrompt } from "@opencode/session-ui/dock-prompt"
import { Icon } from "@opencode/ui/icon"
import { useLanguage } from "@/runtime/i18n/language"
import type { PermissionDecision } from "./permission-machine"

const decodeToolInput = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))

const isString = Schema.is(Schema.String)

export function SessionPermissionDock(props: {
  request: PermissionRequest
  responding: boolean
  onDecide: (response: PermissionDecision) => void
}) {
  const language = useLanguage()
  const studio = () => props.request.metadata?.studioSandbox === true || props.request.metadata?.studioImport === true
  const github = () => props.request.metadata?.studioGitHub === true
  const actions = () => props.request.metadata?.studioActions === true
  const reusable = () => props.request.metadata?.studioReusable === true

  const toolDescription = () => {
    if (actions()) return language.t(props.request.metadata?.studioActionDispatch === true ? "studio.permission.actionsDispatch" : "studio.permission.actions")
    if (github()) return language.t(props.request.metadata?.studioDryRun === true ? "studio.permission.dryRun" : "studio.permission.push")
    if (props.request.metadata?.studioImport === true) return language.t("studio.permission.import")
    if (props.request.metadata?.studioSandbox === true) return language.t("studio.permission.sandbox")
    const key = `settings.permissions.tool.${props.request.action}.description`
    // SAFETY: an action without a curated description returns the key itself, which the check below detects.
    const value = language.t(key as Parameters<typeof language.t>[0])

    if (value === key) return ""

    return value
  }

  const input = () =>
    Option.match(decodeToolInput(props.request.metadata?.input), {
      onNone: () => [],
      onSome: (value) =>
        Object.entries(value).map(([key, item]) => `${key}: ${isString(item) ? item : JSON.stringify(item)}`),
    })
  const diff = () => {
    const value = props.request.metadata?.diff
    return isString(value) ? value : undefined
  }
  const details = () => Option.getOrUndefined(decodeToolInput(props.request.metadata?.input))

  return (
    <DockPrompt
      kind="permission"
      header={
        <div data-slot="permission-row" data-variant="header">
          <span data-slot="permission-icon">
            <Icon name="warning" size="normal" />
          </span>
          <div data-slot="permission-header-title">{language.t("notification.permission.title")}</div>
        </div>
      }
      footer={
        <>
          <div />
          <div data-slot="permission-footer-actions">
            <Button variant="ghost" size="normal" onClick={() => props.onDecide("reject")} disabled={props.responding}>
              {language.t("ui.permission.deny")}
            </Button>
            <Show when={reusable()}>
              <Button variant="neutral" size="normal" onClick={() => props.onDecide("session")} disabled={props.responding}>
                {language.t("studio.permission.allowSession")}
              </Button>
            </Show>
            <Show when={reusable() || props.request.metadata?.studioManual !== true}>
              <Button
                variant="neutral"
                size="normal"
                onClick={() => props.onDecide("always")}
                disabled={props.responding}
              >
                {language.t(reusable() ? "studio.permission.allowProject" : "ui.permission.allowAlways")}
              </Button>
            </Show>
            <Button variant="submit" size="normal" onClick={() => props.onDecide("once")} disabled={props.responding}>
              {language.t("ui.permission.allowOnce")}
            </Button>
          </div>
        </>
      }
    >
      <div data-slot="permission-row">
        <span data-slot="permission-spacer" aria-hidden="true" />
        <Show when={toolDescription()} fallback={<code data-slot="permission-action">{props.request.action}</code>}>
          <div data-slot="permission-hint">{toolDescription()}</div>
        </Show>
      </div>

      <Show when={props.request.message}>
        {(message) => (
          <div data-slot="permission-row">
            <span data-slot="permission-spacer" aria-hidden="true" />
            <div data-slot="permission-hint">{message()}</div>
          </div>
        )}
      </Show>

      <Show when={reusable() && ["edit", "build"].includes(String(props.request.metadata?.studioRuleKind))}>
        <div data-slot="permission-row">
          <span data-slot="permission-spacer" aria-hidden="true" />
          <div data-slot="permission-hint">
            {language.t(props.request.metadata?.studioRuleKind === "edit"
              ? "studio.permission.editRuleScope" : "studio.permission.buildRuleScope")}
          </div>
        </div>
      </Show>

      <Show when={studio() && details()}>
        {(value) => (
          <div data-slot="permission-row">
            <span data-slot="permission-spacer" aria-hidden="true" />
            <div data-slot="permission-input" data-scrollable>
              <div>{language.t("studio.permission.command")}</div>
              <pre dir="ltr" class="m-0 whitespace-pre-wrap break-all"><code>{String(value().command ?? "")}</code></pre>
              <div>{language.t("studio.permission.directory")}</div>
              <code dir="ltr" class="break-all">{String(value().workdir ?? "")}</code>
              <Show when={value().destination}>
                <div>{language.t("studio.permission.destination")}</div>
                <code dir="ltr" class="break-all">{String(value().destination)}</code>
              </Show>
              <Show when={props.request.metadata?.studioSandbox === true}>
                <div>{language.t(actions() ? "studio.permission.actionsNetwork" : props.request.metadata?.studioNetwork === true ? "studio.permission.online" : "studio.permission.offline")}</div>
                <Show when={props.request.metadata?.studioCache === true}>
                  <div>{language.t("studio.permission.dependencyCache")}</div>
                </Show>
                <Show when={!github() && (!actions() || props.request.metadata?.studioWriteback === true)}>
                  <div>{language.t(props.request.metadata?.studioWriteback === true ? "studio.permission.review" : "studio.permission.temporary")}</div>
                </Show>
              </Show>
            </div>
          </div>
        )}
      </Show>
      <Show when={!studio() && input().length > 0}>
        <div data-slot="permission-row">
          <span data-slot="permission-spacer" aria-hidden="true" />
          {/* Scrolls rather than truncates: the user approves these arguments, so all of them must be reachable */}
          <div data-slot="permission-input" data-scrollable>
            <For each={input()}>{(line) => <code class="text-text-weak break-all">{line}</code>}</For>
          </div>
        </div>
      </Show>

      <Show when={props.request.resources.length > 0}>
        <div data-slot="permission-row">
          <span data-slot="permission-spacer" aria-hidden="true" />
          <div data-slot="permission-patterns" class="max-h-36 overflow-auto">
            <For each={props.request.resources.slice(0, 200)}>
              {(pattern) => <code class="text-text-base break-all">{pattern}</code>}
            </For>
            <Show when={props.request.resources.length > 200}>
              <div>{language.t("studio.permission.more", { count: props.request.resources.length - 200 })}</div>
            </Show>
          </div>
        </div>
      </Show>
      <Show when={diff()}>
        {(text) => (
          <div data-slot="permission-row">
            <span data-slot="permission-spacer" aria-hidden="true" />
            <pre dir="ltr" class="max-h-64 min-w-0 overflow-auto rounded-md bg-surface-base p-3 text-xs" tabindex="0">
              <code>{text()}</code>
            </pre>
          </div>
        )}
      </Show>
    </DockPrompt>
  )
}
