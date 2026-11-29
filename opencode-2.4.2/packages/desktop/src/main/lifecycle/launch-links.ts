import { app } from "electron"
import type { Event } from "electron"
import { STUDIO_SCHEME } from "../studio/profile"

// The Studio links the app was started with, held until the deep-link router takes them. Windows and Linux
// pass a link on the command line; macOS sends `open-url` while the app finishes launching, before the router's own
// listener exists.
const pending: string[] = []

const early = (event: Event, url: string) => {
  const [accepted] = deepLinkArguments([url])
  if (accepted) {
    event.preventDefault()
    pending.push(accepted)
  }
}

export function captureLaunchLinks() {
  pending.push(...deepLinkArguments(process.argv))
  app.on("open-url", early)
}

/** The links the app was started with; later ones reach the router's own listener. */
export function takeLaunchLinks() {
  app.off("open-url", early)

  return pending.splice(0)
}

export function deepLinkArguments(argv: readonly string[]) {
  const prefix = `${STUDIO_SCHEME}://`
  return argv.filter((arg) => arg.startsWith(prefix)).map((arg) => `opencode://${arg.slice(prefix.length)}`)
}
