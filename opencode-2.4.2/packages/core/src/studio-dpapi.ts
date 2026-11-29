import path from "node:path"
import type { Pointer } from "bun:ffi"

export async function openStudioDpapi() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    throw new Error("Studio credential protection requires Windows x64.")
  }
  const { dlopen, ptr, toArrayBuffer } = await import("bun:ffi")
  const windows = path.join(process.env.SystemRoot || "C:\\Windows", "System32")
  const args = ["ptr", "ptr", "ptr", "ptr", "ptr", "u32", "ptr"] as const
  const { symbols: crypt } = dlopen(path.join(windows, "crypt32.dll"), {
    CryptProtectData: { args, returns: "i32" },
    CryptUnprotectData: { args, returns: "i32" },
  })
  const { symbols: kernel } = dlopen(path.join(windows, "kernel32.dll"), {
    LocalFree: { args: ["ptr"], returns: "ptr" },
  })

  function convert(input: Buffer, protect: boolean) {
    // DATA_BLOB consists of a DWORD, four bytes of alignment padding, and a pointer on Windows x64.
    const source = Buffer.alloc(16)
    const result = Buffer.alloc(16)
    source.writeUInt32LE(input.length)
    source.writeBigUInt64LE(BigInt(ptr(input)), 8)
    const call = protect ? crypt.CryptProtectData : crypt.CryptUnprotectData
    // CRYPTPROTECT_UI_FORBIDDEN. Without CRYPTPROTECT_LOCAL_MACHINE, only the current user can decrypt.
    if (!call(ptr(source), null, null, null, null, 1, ptr(result))) {
      throw new Error("Windows could not protect or unlock the Studio credential.")
    }
    const address = Number(result.readBigUInt64LE(8)) as Pointer
    const size = result.readUInt32LE()
    const output = new Uint8Array(toArrayBuffer(address, 0, size))
    try {
      return Buffer.from(output)
    } finally {
      if (!protect) output.fill(0)
      kernel.LocalFree(address)
    }
  }

  return {
    protect(value: string) {
      const bytes = Buffer.from(value, "utf8")
      try {
        return convert(bytes, true).toString("base64")
      } finally {
        bytes.fill(0)
      }
    },
    unprotect(value: string) {
      const encrypted = Buffer.from(value, "base64")
      if (!encrypted.length) throw new Error("The Studio credential is empty.")
      const bytes = convert(encrypted, false)
      try {
        return bytes.toString("utf8")
      } finally {
        bytes.fill(0)
      }
    },
  }
}
