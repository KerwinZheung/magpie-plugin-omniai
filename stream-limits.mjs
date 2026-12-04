import { parseTurnLimit } from "./turn-limits.mjs"

const MAX_PREFIX_BYTES = 64 * 1024

class StreamScanner {
  decoder = new TextDecoder()
  text = ""
  started = false
  ended = false
  limit

  push(chunk, final = false) {
    this.text += this.decoder.decode(chunk, { stream: !final })
    if (final) this.text += "\n\n"
    let boundary
    while ((boundary = this.text.match(/\r?\n\r?\n/))) {
      const block = this.text.slice(0, boundary.index)
      this.text = this.text.slice(boundary.index + boundary[0].length)
      if (block.length > MAX_PREFIX_BYTES) continue
      const data = block.split(/\r?\n/)
        .filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).trimStart())
        .join("\n")
      if (data === "[DONE]") {
        this.ended = true
        continue
      }
      let payload
      try { payload = JSON.parse(data) } catch { continue }
      const limit = parseTurnLimit(payload)
      if (limit !== undefined) {
        this.limit = limit
        this.ended = true
        continue
      }
      const choice = payload?.choices?.[0]
      const delta = choice?.delta ?? choice?.message ?? {}
      if ((typeof delta.content === "string" && delta.content.length > 0) ||
          (Array.isArray(delta.content) && delta.content.length > 0) ||
          (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) || delta.function_call) {
        this.started = true
      }
      if (choice?.finish_reason != null) this.ended = true
    }
    if (this.text.length > MAX_PREFIX_BYTES) this.text = ""
  }
}

/** Peek only until the first output or an early error, then forward all bytes in order. */
export async function inspectStreamTurnLimit(response, onLimit, { peek = true, startupTimeoutMs = 1000 } = {}) {
  if (!peek || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    return { response }
  }

  const reader = response.body.getReader()
  const scanner = new StreamScanner()
  const prefix = []
  let pending
  let finished = false
  let bytes = 0
  let observed
  const remember = async () => {
    if (scanner.limit === undefined || scanner.limit === observed) return
    observed = scanner.limit
    try { await onLimit?.(scanner.limit) } catch {}
  }
  const release = () => { try { reader.releaseLock() } catch {} }

  try {
    const deadline = Date.now() + startupTimeoutMs
    while (!scanner.started && !scanner.ended && bytes < MAX_PREFIX_BYTES) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      pending = reader.read()
      pending.catch(() => {})
      let timer
      const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(null), remaining) })
      let chunk
      try { chunk = await Promise.race([pending, timeout]) } finally { clearTimeout(timer) }
      if (chunk === null) break
      pending = undefined
      if (chunk.done) {
        finished = true
        scanner.push(undefined, true)
        break
      }
      const inspected = chunk.value.subarray(0, MAX_PREFIX_BYTES - bytes)
      const remainder = chunk.value.subarray(inspected.byteLength)
      prefix.push(inspected)
      bytes += inspected.byteLength
      scanner.push(inspected)
      if (remainder.byteLength) pending = Promise.resolve({ done: false, value: remainder })
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {})
    release()
    throw error
  }

  const limit = !scanner.started ? scanner.limit : undefined
  if (limit !== undefined) {
    await remember()
  }

  let index = 0
  const body = new ReadableStream({
    async pull(controller) {
      try {
        if (index < prefix.length) {
          controller.enqueue(prefix[index])
          prefix[index++] = undefined
          return
        }
        if (finished) {
          release()
          controller.close()
          return
        }
        const next = pending ?? reader.read()
        pending = undefined
        const chunk = await next
        if (chunk.done) {
          finished = true
          scanner.push(undefined, true)
          await remember()
          release()
          controller.close()
        } else {
          scanner.push(chunk.value)
          await remember()
          controller.enqueue(chunk.value)
        }
      } catch (error) {
        controller.error(error)
        await reader.cancel(error).catch(() => {})
        release()
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {})
      release()
    },
  })
  const wrapped = new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers })
  for (const name of ["url", "redirected", "type"]) Object.defineProperty(wrapped, name, { value: response[name] })
  return { response: wrapped, limit }
}
