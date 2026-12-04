import assert from "node:assert/strict"
import test from "node:test"
import { _internal, packChatHistory } from "../chat-history.mjs"

function conversation(turns) {
  const messages = [{ role: "system", content: "Keep this system message native." }]
  for (let turn = 1; turn <= turns; turn++) {
    messages.push({ role: "user", content: `Question ${turn}` })
    if (turn < turns) messages.push({ role: "assistant", content: `Answer ${turn}` })
  }
  return messages
}

function unpackMessages(packed) {
  const prefix = packed[0]?.role === "system" ? 1 : 0
  const archive = _internal.unpackArchive(packed[prefix])
  assert.ok(archive)
  const restore = value => {
    if (Array.isArray(value)) return value.map(restore)
    if (!value || typeof value !== "object") return value
    if (Number.isSafeInteger(value.archived_attachment)) {
      return archive.attachments[value.archived_attachment - 1]
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, restore(item)]))
  }
  return [...packed.slice(0, prefix), ...restore(archive.archived), ...packed.slice(prefix + 1)]
}

test("packs 101 user turns, keeps the recent history native, and preserves the original records", () => {
  const messages = conversation(101)
  const packed = packChatHistory(messages)
  assert.notEqual(packed, messages)
  assert.equal(packed.filter(message => message.role === "user").length, 96)
  assert.deepEqual(unpackMessages(packed), messages)
})

test("leaves history at or below the limit untouched", () => {
  const messages = conversation(100)
  assert.equal(packChatHistory(messages), messages)
})

test("keeps system messages native and declines unsafe interleaved instructions", () => {
  const messages = conversation(101)
  assert.deepEqual(packChatHistory(messages)[0], messages[0])

  const interleaved = [...messages]
  interleaved.splice(4, 0, { role: "developer", content: "Keep this instruction native." })
  assert.equal(packChatHistory(interleaved), interleaved)
})

test("does not split assistant tool calls from their results", () => {
  const messages = [
    { role: "system", content: "system" },
    { role: "user", content: "task" },
    { role: "assistant", tool_calls: [{ id: "call-1", type: "function", function: { name: "read", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "call-1", content: "exact result" },
  ]
  for (let turn = 2; turn <= 30; turn++) {
    messages.push({ role: "user", content: `Question ${turn}` })
    messages.push({ role: "assistant", content: `Answer ${turn}` })
  }

  const packed = packChatHistory(messages, 20)
  const archive = _internal.unpackArchive(packed[1])
  assert.ok(archive)
  const archivedToolCalls = archive.archived.flatMap(message => message.tool_calls ?? [])
  const nativeToolCalls = packed.slice(2).flatMap(message => message.tool_calls ?? [])
  const archivedResults = archive.archived.filter(message => message.role === "tool")
  const nativeResults = packed.slice(2).filter(message => message.role === "tool")
  assert.equal(archivedToolCalls.length + nativeToolCalls.length, 1)
  assert.equal(archivedResults.length + nativeResults.length, 1)
  assert.equal(archivedToolCalls.length > 0, archivedResults.length > 0)
})

test("preserves user media as native content and flattens an existing archive", () => {
  const messages = conversation(101)
  messages[1].content = [
    { type: "text", text: "Question 1" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
  ]
  const first = packChatHistory(messages)
  const firstArchive = _internal.unpackArchive(first[1])
  assert.deepEqual(firstArchive.attachments, [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }])
  assert.deepEqual(firstArchive.archived[0].content[1], { archived_attachment: 1, original_type: "image_url" })

  const second = packChatHistory(first, 20)
  assert.notEqual(second, first)
  const secondArchive = _internal.unpackArchive(second[1])
  assert.ok(secondArchive)
  assert.deepEqual(secondArchive.attachments, firstArchive.attachments)
  assert.deepEqual(unpackMessages(second), messages)
})
