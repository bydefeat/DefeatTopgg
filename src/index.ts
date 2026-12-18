import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import type { IncomingMessage, Server, ServerResponse } from "node:http"
import {
  arg,
  contextUser,
  type DefeatClient,
  DefeatError,
  defineExtension,
  defineFunction,
  type Extension,
  type Store,
  type Value,
} from "@bydefeat/defeatscript"

export interface WebhookOptions {
  port?: number
  path?: string
  authorization: string
}

export interface TopggOptions {
  token?: string
  botId?: string
  webhook?: WebhookOptions
  autopost?: boolean | number
  api?: string
}

export interface Vote {
  user: string
  bot: string
  type: "upvote" | "test"
  isWeekend: boolean
  query: Record<string, string>
}

export const TOPGG_EVENTS = ["vote"]

const API = "https://top.gg/api"
const VOTE = "topgg:vote:"
const VOTE_TTL = 12 * 3_600_000
const CHECK_TTL = 60_000
const BOT_TTL = 60_000
const PER_MINUTE = 55
const MAX_BODY = 65_536
const AUTOPOST = 1_800_000
const MIN_AUTOPOST = 60_000
const SEEN_TTL = 600_000
const MAX_SEEN = 10_000

const own = (o: Record<string, Value>, k: string): Value => (Object.hasOwn(o, k) ? (o[k] ?? null) : null)
const asError = (e: unknown) => (e instanceof Error ? e : new Error(String(e)))
const digest = (s: string) => createHash("sha256").update(s).digest()
const same = (a: string, b: string) => timingSafeEqual(digest(a), digest(b))

const unref = <T>(timer: T): T => {
  if (typeof timer === "object" && timer !== null) (timer as { unref?: () => void }).unref?.()
  else (globalThis as { Deno?: { unrefTimer?: (id: unknown) => void } }).Deno?.unrefTimer?.(timer)
  return timer
}

const idFromToken = (token?: string): string | undefined => {
  try {
    const id = atob((token ?? "").split(".")[0] ?? "")
    return /^\d{17,20}$/.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

const toQuery = (q: unknown): Record<string, string> => {
  if (typeof q === "string") return Object.fromEntries(new URLSearchParams(q))
  if (typeof q !== "object" || q === null) return {}
  return Object.fromEntries(Object.entries(q).map(([k, v]) => [k, String(v)]))
}

const readBody = async (req: Request): Promise<string | undefined> => {
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY) return undefined
  if (!req.body) return ""
  const reader = req.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.byteLength
    if (size > MAX_BODY) {
      await reader.cancel().catch(() => {})
      return undefined
    }
    text += decoder.decode(value, { stream: true })
  }
}

const deliveryId = (body: unknown, signature: string): string => {
  const b = body as { id?: unknown; data?: { id?: unknown } }
  const id = b.data?.id ?? b.id
  return typeof id === "string" || typeof id === "number" ? `id:${id}` : `sig:${signature}`
}

export const isWeekend = (date = new Date()): boolean => [5, 6, 0].includes(date.getUTCDay())

export const parseVote = (body: unknown): Vote | "ignore" | undefined => {
  if (typeof body !== "object" || body === null) return undefined
  const b = body as Record<string, unknown>
  if (typeof b.data === "object" && b.data !== null && typeof b.type === "string") {
    if (b.type !== "vote.create" && b.type !== "webhook.test") return "ignore"
    const d = b.data as {
      weight?: unknown
      query?: unknown
      user?: { platform_id?: unknown }
      project?: { platform_id?: unknown }
    }
    const user = d.user?.platform_id
    if (typeof user !== "string" || !user) return undefined
    return {
      user,
      bot: String(d.project?.platform_id ?? ""),
      type: b.type === "webhook.test" ? "test" : "upvote",
      isWeekend: Number(d.weight ?? 1) > 1,
      query: toQuery(d.query),
    }
  }
  if (typeof b.user !== "string" || !b.user || (b.type !== "upvote" && b.type !== "test")) return undefined
  return {
    user: b.user,
    bot: String(b.bot ?? ""),
    type: b.type,
    isWeekend: b.isWeekend === true,
    query: toQuery(b.query),
  }
}

export class Topgg {
  client?: DefeatClient
  server?: Server
  readonly options: Omit<TopggOptions, "token">
  readonly #token: string
  private readonly api: string
  private readonly checks = new Map<string, { voted: boolean; until: number }>()
  private botInfo?: { data: Record<string, Value>; until: number }
  private sent: number[] = []
  private blockedUntil = 0
  private readonly timers: ReturnType<typeof setTimeout>[] = []
  private readonly seen = new Map<string, number>()

  constructor({ token = "", ...options }: TopggOptions) {
    const hook = options.webhook
    if (hook) {
      if (typeof hook.authorization !== "string" || !hook.authorization)
        throw new DefeatError("DefeatTopgg: webhook needs authorization, the secret set on Top.gg")
      if (hook.port !== undefined && (!Number.isInteger(hook.port) || hook.port < 0 || hook.port > 65535))
        throw new DefeatError("DefeatTopgg: webhook port must be a whole number from 0 to 65535")
      if (hook.path !== undefined && !hook.path.startsWith("/"))
        throw new DefeatError("DefeatTopgg: webhook path must start with /")
    }
    if (options.autopost !== undefined && typeof options.autopost !== "boolean") {
      if (!Number.isFinite(options.autopost) || options.autopost <= 0)
        throw new DefeatError("DefeatTopgg: autopost is true, false or an interval in milliseconds")
    }
    this.#token = token
    this.options = options
    this.api = (options.api ?? API).replace(/\/+$/, "")
  }

  get store(): Store {
    if (!this.client) throw new DefeatError("DefeatTopgg is not set up on a client")
    return this.client.baseStore
  }

  get botId(): string {
    const id = this.options.botId || this.client?.user?.id || idFromToken(this.client?.options.token)
    if (!id) throw new DefeatError("DefeatTopgg does not know the bot ID, pass botId")
    return id
  }

  get interval(): number {
    const a = this.options.autopost
    if (!a) return 0
    return a === true ? AUTOPOST : Math.max(a, MIN_AUTOPOST)
  }

  async attach(client: DefeatClient): Promise<void> {
    this.client = client
    const every = this.interval
    if (every) {
      this.timers.push(
        unref(setTimeout(this.autopost, Math.min(MIN_AUTOPOST, every))),
        unref(setInterval(this.autopost, every)),
      )
    }
    const hook = this.options.webhook
    if (hook?.port !== undefined) {
      const path = hook.path ?? "/topgg"
      const { createServer } = await import("node:http")
      const server = createServer((req, res) => {
        if (new URL(req.url ?? "/", "http://localhost").pathname === path) this.listener(req, res)
        else res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("Not found")
      })
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(hook.port, () => {
          server.off("error", reject)
          resolve()
        })
      })
      server.on("error", (e) => this.client?.report(e))
      this.server = server
    }
  }

  close(): void {
    for (const t of this.timers.splice(0)) clearTimeout(t)
    this.server?.close()
    this.server?.closeAllConnections?.()
    this.server = undefined
  }

  autopost = async (): Promise<void> => {
    const client = this.client
    if (!client?.readyAt || client.cache.raw.guilds.size === 0) return
    try {
      await this.postStats("autopost")
    } catch (e) {
      client.report(e)
    }
  }

  async request<T>(fn: string, method: string, path: string, body?: unknown): Promise<T> {
    if (!this.#token) throw new DefeatError(`${fn}: DefeatTopgg needs token, the API token from Top.gg`)
    const now = Date.now()
    if (this.blockedUntil > now)
      throw new DefeatError(
        `${fn}: Top.gg rate limited this token, try again in ${Math.ceil((this.blockedUntil - now) / 1000)}s`,
      )
    this.sent = this.sent.filter((t) => t > now - 60_000)
    const first = this.sent[0]
    if (first !== undefined && this.sent.length >= PER_MINUTE)
      throw new DefeatError(
        `${fn}: over ${PER_MINUTE} Top.gg requests a minute, try again in ${Math.ceil((first + 60_000 - now) / 1000)}s`,
      )
    this.sent.push(now)
    let res: Response
    try {
      res = await fetch(this.api + path, {
        method,
        headers: {
          Authorization: this.#token,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (e) {
      throw new DefeatError(`${fn}: Top.gg is unreachable: ${asError(e).message}`)
    }
    const json = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (res.status === 429) {
      const wait = Number(json?.["retry-after"] ?? res.headers.get("retry-after") ?? 3600)
      this.blockedUntil = Date.now() + (Number.isFinite(wait) ? wait : 3600) * 1000
      throw new DefeatError(`${fn}: Top.gg rate limited this token, try again in ${Math.ceil(wait)}s`)
    }
    if (res.status === 401 || res.status === 403)
      throw new DefeatError(`${fn}: Top.gg refused the token (${res.status}), check the token option`)
    if (!res.ok) {
      const detail = json?.error ?? json?.message ?? json?.detail
      throw new DefeatError(`${fn}: Top.gg API ${res.status}${typeof detail === "string" ? `: ${detail}` : ""}`)
    }
    return json as T
  }

  async lastVote(user: string): Promise<number | undefined> {
    const at = await this.store.get(VOTE + user)
    return typeof at === "number" ? at : undefined
  }

  async hasVoted(user: string, fn = "$hasVoted"): Promise<boolean> {
    const now = Date.now()
    const last = await this.lastVote(user)
    if (last !== undefined && now - last < VOTE_TTL) return true
    const hit = this.checks.get(user)
    if (hit && hit.until > now) return hit.voted
    const res = await this.request<{ voted?: number }>(
      fn,
      "GET",
      `/bots/${this.botId}/check?userId=${encodeURIComponent(user)}`,
    )
    const voted = res?.voted === 1
    if (this.checks.size >= 10_000) for (const [k, v] of this.checks) if (v.until <= now) this.checks.delete(k)
    this.checks.set(user, { voted, until: now + CHECK_TTL })
    return voted
  }

  async bot(fn = "$topggBot"): Promise<Record<string, Value>> {
    if (this.botInfo && this.botInfo.until > Date.now()) return this.botInfo.data
    const data = await this.request<Record<string, Value>>(fn, "GET", `/bots/${this.botId}`)
    this.botInfo = { data, until: Date.now() + BOT_TTL }
    return data
  }

  async postStats(fn = "$postBotStats", serverCount?: number, shardCount?: number): Promise<void> {
    const client = this.client
    if (!client) throw new DefeatError("DefeatTopgg is not set up on a client")
    const servers = serverCount ?? client.cache.raw.guilds.size
    const shards = shardCount ?? client.shardCount
    if (!Number.isSafeInteger(servers) || servers < 1)
      throw new DefeatError(`${fn}: the server count must be a whole number above 0, got ${servers}`)
    if (!Number.isSafeInteger(shards) || shards < 1)
      throw new DefeatError(`${fn}: the shard count must be a whole number above 0, got ${shards}`)
    await this.request(fn, "POST", `/bots/${this.botId}/stats`, { server_count: servers, shard_count: shards })
    this.botInfo = undefined
  }

  private authorized(headers: Headers, raw: string, secret: string): boolean {
    if (secret.startsWith("whs_")) {
      const signature = headers.get("x-topgg-signature") ?? ""
      const parts = Object.fromEntries(signature.split(",").map((p) => p.trim().split("=", 2)))
      const t = Number(parts.t)
      if (!parts.v1 || !Number.isFinite(t) || Math.abs(Date.now() / 1000 - t) > 300) return false
      return same(createHmac("sha256", secret).update(`${parts.t}.${raw}`).digest("hex"), parts.v1)
    }
    return same(headers.get("authorization") ?? "", secret)
  }

  private fresh(id: string): boolean {
    const now = Date.now()
    for (const [k, until] of this.seen) {
      if (until > now && this.seen.size < MAX_SEEN) break
      this.seen.delete(k)
    }
    if (this.seen.has(id)) return false
    this.seen.set(id, now + SEEN_TTL)
    return true
  }

  async receive(method: string, headers: Headers, raw: string): Promise<{ status: number; body: string }> {
    if (method !== "POST") return { status: 405, body: "Method not allowed" }
    const client = this.client
    if (!client) return { status: 503, body: "Not ready, try again in a moment" }
    const secret = this.options.webhook?.authorization
    if (!secret || !this.authorized(headers, raw, secret)) return { status: 401, body: "Unauthorized" }
    let body: unknown
    try {
      body = JSON.parse(raw)
    } catch {
      return { status: 400, body: "Invalid JSON" }
    }
    const vote = parseVote(body)
    if (vote === "ignore") return { status: 200, body: "OK" }
    if (!vote) return { status: 400, body: "Not a vote" }
    const id = secret.startsWith("whs_") ? deliveryId(body, headers.get("x-topgg-signature") ?? "") : undefined
    if (id !== undefined && !this.fresh(id)) return { status: 200, body: "OK" }
    try {
      if (vote.type === "upvote") await this.store.set(VOTE + vote.user, Date.now())
    } catch (e) {
      if (id !== undefined) this.seen.delete(id)
      throw e
    }
    this.checks.delete(vote.user)
    client.emit("vote", { event: { ...vote, user_id: vote.user } })
    return { status: 200, body: "OK" }
  }

  handle = async (req: Request): Promise<Response> => {
    const raw = await readBody(req)
    const r = raw === undefined ? { status: 413, body: "Too large" } : await this.receive(req.method, req.headers, raw)
    return new Response(r.body, { status: r.status, headers: { "Content-Type": "text/plain; charset=utf-8" } })
  }

  listener = (req: IncomingMessage, res: ServerResponse): void => {
    const chunks: Buffer[] = []
    let size = 0
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size <= MAX_BODY) chunks.push(chunk)
    })
    req.on("error", () => res.destroy())
    req.on("end", () => {
      const reply = (status: number, body: string) =>
        res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" }).end(body)
      if (size > MAX_BODY) return reply(413, "Too large")
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) if (typeof v === "string") headers.set(k, v)
      this.receive(req.method ?? "GET", headers, Buffer.concat(chunks).toString("utf8"))
        .then((r) => reply(r.status, r.body))
        .catch((e) => {
          this.client?.report(e)
          if (!res.headersSent) reply(500, "Something went wrong")
          else res.end()
        })
    })
  }
}

const voteEvent = (ctx: { data?: unknown }, fn: string): Record<string, Value> => {
  const data = ctx.data as { command?: { type?: string }; event?: Record<string, Value> } | undefined
  if (data?.command?.type !== "vote" || !data.event) throw new DefeatError(`${fn} can only be used in the vote event`)
  return data.event
}

const functions = (topgg: Topgg) => [
  defineFunction({
    name: "$hasVoted",
    args: [arg.string().optional()],
    run: (ctx, user) => topgg.hasVoted(contextUser(ctx, "$hasVoted", user)),
  }),
  defineFunction({
    name: "$lastVote",
    args: [arg.string().optional()],
    run: async (ctx, user) => (await topgg.lastVote(contextUser(ctx, "$lastVote", user))) ?? null,
  }),
  defineFunction({
    name: "$voteCount",
    args: [arg.bool().optional()],
    run: async (_ctx, monthly) => {
      const bot = await topgg.bot("$voteCount")
      return Number((monthly ? bot.monthlyPoints : bot.points) ?? 0)
    },
  }),
  defineFunction({
    name: "$topggBot",
    args: [arg.string().optional()],
    run: async (_ctx, property) => {
      const bot = await topgg.bot("$topggBot")
      return property ? own(bot, property) : bot
    },
  }),
  defineFunction({
    name: "$postBotStats",
    tier: "admin",
    args: [arg.number().optional(), arg.number().optional()],
    run: (_ctx, servers, shards) => topgg.postStats("$postBotStats", servers, shards),
  }),
  defineFunction({
    name: "$isWeekend",
    run: (ctx) => {
      const event = (ctx.data as { command?: { type?: string }; event?: { isWeekend?: unknown } } | undefined) ?? {}
      return event.command?.type === "vote" && typeof event.event?.isWeekend === "boolean"
        ? event.event.isWeekend
        : isWeekend()
    },
  }),
  defineFunction({
    name: "$voteData",
    args: [arg.string().optional()],
    run: (ctx, property) => {
      const event = voteEvent(ctx, "$voteData")
      return property ? own(event, property) : event
    },
  }),
]

export function defeatTopgg(options: TopggOptions): Extension & {
  topgg: Topgg
  handle: (req: Request) => Promise<Response>
  listener: (req: IncomingMessage, res: ServerResponse) => void
  destroy: (client: DefeatClient) => void
} {
  const topgg = new Topgg(options)
  return {
    topgg,
    handle: topgg.handle,
    listener: topgg.listener,
    destroy: () => topgg.close(),
    ...defineExtension({
      name: "@bydefeat/defeat.topgg",
      functions: functions(topgg),
      events: TOPGG_EVENTS,
      setup: (client) => topgg.attach(client),
    }),
  }
}

export const definitions = (): Extension => defeatTopgg({})
