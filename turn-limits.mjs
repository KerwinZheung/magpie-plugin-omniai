import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"

export const DEFAULT_TURN_LIMIT = 100
export const TURN_LIMIT_TTL_MS = 60 * 60 * 1000
export const TURN_LIMIT_CACHE_FILE = "omniai-turn-limits.json"

const SCOPE = /^[a-f0-9]{64}$/
const writes = new Map()

function positiveInteger(value) {
  if (typeof value === "string" && /^\d+$/.test(value)) value = Number(value)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function matchingNumbers(message, patterns) {
  const numbers = patterns.flatMap(pattern => [...message.matchAll(pattern)])
    .map(match => positiveInteger(match[1]))
  if (!numbers.length || numbers.some(value => value === undefined) || !numbers.every(value => value === numbers[0])) {
    return undefined
  }
  return numbers[0]
}

export function parseTurnLimit(payload) {
  const error = payload?.error ?? payload?.response?.error ?? payload
  if (error?.code !== "session_turn_limit_exceeded") return undefined
  for (const field of ["max_turns", "turn_limit", "limit"]) {
    const value = positiveInteger(error[field])
    if (value !== undefined) return value
  }

  const message = typeof error.message === "string" ? error.message : ""
  if (!message) return undefined
  const explicit = matchingNumbers(message, [
    /(?:limit|maximum|max)\s*(?:of|is|:|=)?\s*(\d+)\s*(?:user\s+)?(?:turns?|rounds?)\b/gi,
    /(?:上限|限制)\s*(?:为|是|[:：])?\s*(\d+)\s*轮/gi,
  ])
  if (explicit !== undefined) return explicit
  return matchingNumbers(message, [
    /(?:has\s+)?reached\s+(\d+)\s*(?:user\s+)?(?:turns?|rounds?)\b/gi,
    /(?:已满|满)\s*(\d+)\s*轮/gi,
    /(\d+)\s*轮(?:对话)?/gi,
  ])
}

export function turnLimitScope(baseUrl, credential, model) {
  if (typeof credential !== "string" || !credential || typeof model !== "string" || !model) return undefined
  try {
    const url = new URL(baseUrl)
    const gateway = `${url.origin}${url.pathname.replace(/\/+$/, "")}`
    return createHash("sha256").update(JSON.stringify([gateway, credential, model])).digest("hex")
  } catch {
    return undefined
  }
}

function validEntry(entry, now) {
  return Number.isSafeInteger(entry?.limit) && entry.limit > 0 && Number.isSafeInteger(entry?.at) &&
    entry.at <= now && now - entry.at < TURN_LIMIT_TTL_MS
}

async function readEntries(file, now) {
  if (!file) return {}
  try {
    const text = await readFile(file, "utf8")
    if (text.length > 1024 * 1024) return {}
    const data = JSON.parse(text)
    if (data?.version !== 1 || !data.limits || typeof data.limits !== "object") return {}
    const time = now()
    return Object.fromEntries(Object.entries(data.limits)
      .filter(([scope, entry]) => SCOPE.test(scope) && validEntry(entry, time))
      .map(([scope, entry]) => [scope, { limit: entry.limit, at: entry.at }]))
  } catch {
    return {}
  }
}

async function persist(file, scope, entry, now) {
  const previous = writes.get(file) ?? Promise.resolve()
  const task = previous.catch(() => {}).then(async () => {
    const limits = await readEntries(file, now)
    const current = limits[scope]
    // Concurrent observations should not replace a stricter fresh limit with a larger one.
    limits[scope] = validEntry(current, now()) && current.limit < entry.limit ? current : entry
    await mkdir(dirname(file), { recursive: true })
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    try {
      await writeFile(temporary, JSON.stringify({ version: 1, limits }) + "\n", { encoding: "utf8", mode: 0o600 })
      await rename(temporary, file)
    } finally {
      await rm(temporary, { force: true }).catch(() => {})
    }
    return limits[scope]
  })
  writes.set(file, task)
  try {
    return await task
  } catch {
    return undefined
  } finally {
    if (writes.get(file) === task) writes.delete(file)
  }
}

export function createTurnLimitCache(directory, { now = Date.now } = {}) {
  const file = typeof directory === "string" && directory.trim()
    ? resolve(directory, TURN_LIMIT_CACHE_FILE) : undefined
  const memory = new Map()

  return {
    async get(scope) {
      if (!SCOPE.test(scope ?? "")) return undefined
      const time = now()
      const remembered = memory.get(scope)
      if (validEntry(remembered, time)) return remembered.limit
      memory.delete(scope)
      const stored = (await readEntries(file, now))[scope]
      if (!validEntry(stored, now())) return undefined
      memory.set(scope, stored)
      return stored.limit
    },
    async remember(scope, limit) {
      if (!SCOPE.test(scope ?? "") || positiveInteger(limit) === undefined) return
      const entry = { limit, at: now() }
      const current = memory.get(scope)
      const selected = validEntry(current, now()) && current.limit < limit ? current : entry
      memory.set(scope, selected)
      if (file) {
        const saved = await persist(file, scope, entry, now)
        if (saved && selected === entry) memory.set(scope, saved)
      }
    },
  }
}
