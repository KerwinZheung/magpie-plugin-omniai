import assert from "node:assert/strict"
import test from "node:test"
import { inspectStreamTurnLimit } from "../stream-limits.mjs"

const event = payload => `data: ${JSON.stringify(payload)}\n\n`

test("detects an early SSE turn-limit error and forwards the original bytes", async () => {
  const payload = { error: { code: "session_turn_limit_exceeded", message: "The limit is 20 turns." } }
  const original = event(payload)
  let observed
  const response = new Response(original, { headers: { "content-type": "text/event-stream" }, status: 400 })
  const inspected = await inspectStreamTurnLimit(response, limit => { observed = limit })
  assert.equal(inspected.limit, 20)
  assert.equal(observed, 20)
  assert.equal(await inspected.response.text(), original)
})

test("does not flag ordinary content as a limit error", async () => {
  const original = event({ choices: [{ delta: { content: "hello" } }] })
  const response = new Response(original, { headers: { "content-type": "text/event-stream" } })
  const inspected = await inspectStreamTurnLimit(response)
  assert.equal(inspected.limit, undefined)
  assert.equal(await inspected.response.text(), original)
})
