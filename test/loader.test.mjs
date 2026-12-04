import assert from "node:assert/strict"
import test from "node:test"
import { OmniAIPlugin } from "../index.mjs"

function conversation(turns) {
  const messages = [{ role: "system", content: "Preserve this system message." }]
  for (let turn = 1; turn <= turns; turn++) {
    messages.push({ role: "user", content: `Question ${turn}` })
    if (turn < turns) messages.push({ role: "assistant", content: `Answer ${turn}` })
  }
  return messages
}

async function withFetch(transport, check) {
  const original = globalThis.fetch
  globalThis.fetch = transport
  try {
    await check()
  } finally {
    globalThis.fetch = original
  }
}

async function createLoader(options = {}) {
  const plugin = await OmniAIPlugin({ client: {} }, options)
  return plugin.auth.loader(async () => ({ type: "api", key: "sk-loader-test" }))
}

test("loader packs histories beyond 100 turns and adds the OmniAI API key", async () => {
  let sentBody
  let sentAuthorization
  await withFetch(async (_request, init) => {
    sentBody = JSON.parse(init.body)
    sentAuthorization = new Headers(init.headers).get("authorization")
    return Response.json({ choices: [] })
  }, async () => {
    const loader = await createLoader()
    const response = await loader.fetch("https://sub.omniai.cc/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", stream: false, messages: conversation(101) }),
    })
    assert.equal(response.status, 200)
    assert.equal(sentAuthorization, "Bearer sk-loader-test")
    assert.equal(sentBody.messages.filter(message => message.role === "user").length, 96)
    assert.deepEqual(sentBody.messages[0], conversation(101)[0])
  })
})

test("learns a lower explicit limit and retries once with packed history", async () => {
  const sentCounts = []
  await withFetch(async (_request, init) => {
    const body = JSON.parse(init.body)
    sentCounts.push(body.messages.filter(message => message.role === "user").length)
    return sentCounts.length === 1
      ? Response.json({ error: { code: "session_turn_limit_exceeded", message: "The limit is 20 turns." } }, { status: 400 })
      : Response.json({ choices: [] })
  }, async () => {
    const loader = await createLoader()
    const response = await loader.fetch("https://sub.omniai.cc/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", messages: conversation(21) }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(sentCounts, [21, 16])
  })
})

test("replays a Request input safely when the gateway requires a retry", async () => {
  const sentCounts = []
  await withFetch(async (request, init) => {
    const requestBody = init?.body ?? (request instanceof Request ? await request.clone().text() : undefined)
    const body = JSON.parse(requestBody)
    sentCounts.push(body.messages.filter(message => message.role === "user").length)
    return sentCounts.length === 1
      ? Response.json({ error: { code: "session_turn_limit_exceeded", message: "The limit is 20 turns." } }, { status: 400 })
      : Response.json({ choices: [] })
  }, async () => {
    const loader = await createLoader()
    const request = new Request("https://sub.omniai.cc/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", messages: conversation(21) }),
    })
    const response = await loader.fetch(request)
    assert.equal(response.status, 200)
    assert.deepEqual(sentCounts, [21, 16])
  })
})

test("retries an early streaming turn-limit error and preserves the successful stream", async () => {
  const sentCounts = []
  const success = `data: ${JSON.stringify({ choices: [{ delta: { content: "continued" } }] })}\n\n`
  await withFetch(async (_request, init) => {
    const body = JSON.parse(init.body)
    sentCounts.push(body.messages.filter(message => message.role === "user").length)
    if (sentCounts.length > 1) {
      return new Response(success, { headers: { "content-type": "text/event-stream" } })
    }
    const failure = `data: ${JSON.stringify({
      error: { code: "session_turn_limit_exceeded", message: "The limit is 20 turns." },
    })}\n\n`
    return new Response(failure, { headers: { "content-type": "text/event-stream" }, status: 400 })
  }, async () => {
    const loader = await createLoader()
    const response = await loader.fetch("https://sub.omniai.cc/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", stream: true, messages: conversation(101) }),
    })
    assert.equal(response.status, 200)
    assert.deepEqual(sentCounts, [96, 16])
    assert.equal(await response.text(), success)
  })
})

test("historyPacking false leaves request history unchanged", async () => {
  let sentBody
  await withFetch(async (_request, init) => {
    sentBody = JSON.parse(init.body)
    return Response.json({ choices: [] })
  }, async () => {
    const loader = await createLoader({ historyPacking: false })
    const originalMessages = conversation(101)
    await loader.fetch("https://sub.omniai.cc/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-6.1-sol", messages: originalMessages }),
    })
    assert.deepEqual(sentBody.messages, originalMessages)
  })
})
