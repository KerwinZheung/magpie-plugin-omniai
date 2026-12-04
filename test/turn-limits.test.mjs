import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createTurnLimitCache,
  parseTurnLimit,
  TURN_LIMIT_CACHE_FILE,
  TURN_LIMIT_TTL_MS,
  turnLimitScope,
} from "../turn-limits.mjs"

const rejection = message => ({ error: { code: "session_turn_limit_exceeded", message } })

test("parses explicit English and Chinese turn limits but ignores unrelated errors", () => {
  assert.equal(parseTurnLimit(rejection("This conversation has reached 100 turns.")), 100)
  assert.equal(parseTurnLimit(rejection("You sent 101 turns; the limit is 100 turns.")), 100)
  assert.equal(parseTurnLimit(rejection("当前会话已满 20 轮对话")), 20)
  assert.equal(parseTurnLimit({ error: { code: "rate_limit_exceeded", message: "100 turns" } }), undefined)
  assert.equal(parseTurnLimit(rejection("Please start a new session.")), undefined)
})

test("scopes cached limits by gateway, credential, and model without storing credentials", async () => {
  const scope = turnLimitScope("https://sub.omniai.cc/v1", "sk-private-test", "model-a")
  assert.match(scope, /^[a-f0-9]{64}$/)
  assert.notEqual(scope, turnLimitScope("https://sub.omniai.cc/v1", "sk-other", "model-a"))
  assert.notEqual(scope, turnLimitScope("https://sub.omniai.cc/v1", "sk-private-test", "model-b"))
  assert.equal(turnLimitScope("bad url", "sk-test", "model-a"), undefined)

  const directory = await mkdtemp(join(tmpdir(), "omniai-turn-limits-"))
  try {
    const cache = createTurnLimitCache(directory)
    await cache.remember(scope, 20)
    const persisted = await readFile(join(directory, TURN_LIMIT_CACHE_FILE), "utf8")
    assert.equal(persisted.includes("sk-private-test"), false)
    assert.equal(await createTurnLimitCache(directory).get(scope), 20)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("expires observed limits after one hour", async () => {
  let now = 10_000
  const cache = createTurnLimitCache(undefined, { now: () => now })
  const scope = turnLimitScope("https://sub.omniai.cc/v1", "sk-test", "model-a")
  await cache.remember(scope, 20)
  assert.equal(await cache.get(scope), 20)
  now += TURN_LIMIT_TTL_MS
  assert.equal(await cache.get(scope), undefined)
})
