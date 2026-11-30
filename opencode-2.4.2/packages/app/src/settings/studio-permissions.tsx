import { Button } from "@opencode/ui/button"
import type { PermissionStudioUpdateInput } from "@opencode/client/promise"
import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import type { ServerConnection } from "@/runtime/server/registry"
import { useServerCtx } from "@/runtime/server/runtime"

const profiles = ["strict", "balanced", "trusted"] as const

function ruleParts(resource: string | null | undefined): string[] {
  if (!resource) return []
  try {
    const value: unknown = JSON.parse(resource)
    return Array.isArray(value) && value.every((part) => typeof part === "string") ? value : []
  } catch {
    return []
  }
}

export function StudioPermissions(props: { server: ServerConnection.Any; directory?: string }) {
  const language = useLanguage()
  const ctx = useServerCtx(() => props.server)
  const [selected, select] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const [reset, setReset] = createSignal(false)
  const directories = createMemo(() => [...new Set([
    ...(props.directory ? [props.directory] : []),
    ...(ctx()?.projects.list().map((project) => project.worktree) ?? []),
  ])])
  const directory = () => selected() || directories()[0]
  const query = createMemo(() => {
    const api = ctx()?.sdk.api.permission.studio
    const path = directory()
    return api && path ? { api, location: { directory: path } } : undefined
  })
  const [state, { refetch }] = createResource(query, ({ api, location }) => api.get({ location }))

  async function update(change: PermissionStudioUpdateInput["change"]) {
    const target = query()
    if (!target || busy()) return
    setBusy(true)
    setFailed(false)
    try {
      const response = await target.api.update({ change, location: target.location })
      setFailed(!response.updated)
      await refetch()
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <div class="settings-tab-header">
        <h2 class="settings-tab-title">{language.t("studio.security.title")}</h2>
      </div>
      <div class="settings-tab-body flex flex-col gap-4" aria-busy={busy() || state.loading}>
        <h3>{language.t("studio.security.permissions")}</h3>
        <Show when={directories().length} fallback={<p>{language.t("studio.security.openProject")}</p>}>
          <label class="flex flex-col gap-1">
            {language.t("studio.security.project")}
            <select class="w-full bg-surface-base p-2" value={directory()} disabled={busy()} onChange={(e) => {
              select(e.currentTarget.value)
              setReset(false)
              setFailed(false)
            }}>
              <For each={directories()}>{(path) => <option value={path}>{path}</option>}</For>
            </select>
          </label>
        </Show>
        <Show when={state.error || failed()}>
          <p role="alert">{language.t("studio.security.failed")}</p>
        </Show>
        <Show when={!state.error && !state.loading && state()?.enabled && state()} keyed>
          {(settings) => (
            <>
              <label class="flex flex-col gap-1">
                {language.t("studio.security.profile")}
                <select class="w-full bg-surface-base p-2" value={settings.profile} disabled={busy()} onChange={(e) => {
                  const profile = profiles.find((value) => value === e.currentTarget.value)
                  if (profile) void update({ type: "profile", profile })
                }}>
                  <For each={profiles}>{(profile) => <option value={profile}>{language.t(`studio.security.${profile}`)}</option>}</For>
                </select>
              </label>
              <p>{language.t(`studio.security.${settings.profile}.description`)}</p>
              <h3>{language.t("studio.security.rules")}</h3>
              <Show when={settings.rules.length} fallback={<p>{language.t("studio.security.empty")}</p>}>
                <For each={settings.rules}>
                  {(rule) => {
                    const [command, workdir, kind, fingerprint] = ruleParts(rule.resource)
                    const editable = kind === undefined
                    const [editing, edit] = createSignal(false)
                    return (
                      <form class="flex flex-col gap-2" onSubmit={(e) => {
                        e.preventDefault()
                        const values = new FormData(e.currentTarget)
                        void update({
                          type: "edit", id: rule.id, command: String(values.get("command")), workdir: String(values.get("workdir")),
                        })
                      }}>
                        <Show when={editing()} fallback={
                          <div class="flex flex-col gap-1">
                            <code dir="ltr" class="break-all">{command} · {workdir}</code>
                            <Show when={kind === "build"}>
                              <span title={fingerprint}>{language.t("studio.security.buildRule")} · {fingerprint?.slice(0, 12)}</span>
                            </Show>
                            <Show when={kind === "edit"}>
                              <span>{language.t("studio.security.editRule")}</span>
                            </Show>
                          </div>
                        }>
                          <label>{language.t("studio.permission.command")}
                            <input name="command" required class="ml-2 bg-surface-base p-1" value={command} />
                          </label>
                          <label>{language.t("studio.permission.directory")}
                            <input name="workdir" required class="ml-2 bg-surface-base p-1" value={workdir} />
                          </label>
                        </Show>
                        <div class="flex flex-wrap gap-2">
                          <Show when={editing()}>
                            <button type="submit" disabled={busy()}>{language.t("studio.security.save")}</button>
                          </Show>
                          <Show when={editable}>
                            <Button type="button" variant="neutral" disabled={busy()} onClick={() => edit(!editing())}>
                              {language.t(editing() ? "studio.security.cancel" : "studio.security.edit")}
                            </Button>
                          </Show>
                          <Button type="button" variant="neutral" disabled={busy()} onClick={() => void update({ type: "remove", id: rule.id })}>
                            {language.t("studio.security.remove")}
                          </Button>
                        </div>
                      </form>
                    )
                  }}
                </For>
              </Show>
              <div class="flex flex-wrap gap-2">
                <Button variant="neutral" disabled={busy()} onClick={() => {
                  if (!reset()) return setReset(true)
                  setReset(false)
                  void update({ type: "reset" })
                }}>{language.t(reset() ? "studio.security.confirmReset" : "studio.security.reset")}</Button>
                <Show when={reset()}>
                  <Button variant="ghost" onClick={() => setReset(false)}>{language.t("studio.security.cancel")}</Button>
                </Show>
              </div>
              <h3>{language.t("studio.security.journal")}</h3>
              <Button variant="ghost" disabled={busy()} onClick={() => void refetch()}>{language.t("studio.security.refresh")}</Button>
              <Show when={settings.journal.length} fallback={<p>{language.t("studio.security.empty")}</p>}>
                <ul class="flex flex-col gap-2">
                  <For each={settings.journal}>{(entry) => (
                    <li class="break-all">
                      <time dateTime={new Date(entry.time).toISOString()}>{new Date(entry.time).toLocaleString()}</time>
                      {" · "}{language.t(`studio.security.${entry.result}`)}
                      {" · "}<code>{ruleParts(entry.rule).slice(0, 2).join(" · ") || entry.action}</code>
                    </li>
                  )}</For>
                </ul>
              </Show>
            </>
          )}
        </Show>
      </div>
    </>
  )
}
