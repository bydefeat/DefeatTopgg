import { afterEach, describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { arg, Container, compile, DefeatClient, defineFunction, run } from "@bydefeat/defeatscript"
import { defeatTopgg, isWeekend, parseVote, type TopggOptions } from "@/index"

const BOT = "123456789012345678"
const DISCORD_TOKEN = `${btoa(BOT)}.x.y`
const TOKEN = "topgg-secret-token"
const AUTH = "hook-secret"

const cleanups: (() => unknown)[] = []
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c()
})

const until = async (cond: () => unknown, ms = 3000) => {
  const end = Date.now() + ms
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting")
    await Bun.sleep(5)
  }
}

interface Call {
  method: string
  path: string
  auth: string
  body: unknown
}

const fakeTopgg = () => {
  const fake = {
    calls: [] as Call[],
    voters: new Set<string>(),
    stats: undefined as unknown,
    rateLimit: false,
    bot: { id: BOT, username: "Defeat", points: 120, monthlyPoints: 7, server_count: 3 } as Record<string, unknown>,
  }
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url)
      const auth = req.headers.get("authorization") ?? ""
      const raw = await req.text()
      fake.calls.push({
        method: req.method,
        path: url.pathname + url.search,
        auth,
        body: raw ? JSON.parse(raw) : undefined,
      })
      if (auth !== TOKEN) return Response.json({ error: "Unauthorized" }, { status: 401 })
      if (fake.rateLimit) return Response.json({ "retry-after": 3600 }, { status: 429 })
      if (url.pathname === `/bots/${BOT}/check`)
        return Response.json({ voted: fake.voters.has(url.searchParams.get("userId") ?? "") ? 1 : 0 })
      if (url.pathname === `/bots/${BOT}/stats` && req.method === "POST") {
        fake.stats = JSON.parse(raw)
        return new Response(null, { status: 200 })
      }
      if (url.pathname === `/bots/${BOT}`) return Response.json(fake.bot)
      return Response.json({ error: "Not found" }, { status: 404 })
    },
  })
  cleanups.push(() => server.stop(true))
  return { fake, api: `http://localhost:${server.port}` }
}

const setup = async (options: Partial<TopggOptions> = {}, withWebhook = true) => {
  const { fake, api } = fakeTopgg()
  const events: string[] = []
  const errors: unknown[] = []
  const ext = defeatTopgg({
    token: TOKEN,
    api,
    ...(withWebhook ? { webhook: { port: 0, authorization: AUTH } } : {}),
    ...options,
  })
  const client = new DefeatClient({
    token: DISCORD_TOKEN,
    extensions: [ext],
    onError: (e) => errors.push(e),
    functions: [
      defineFunction({
        name: "$record",
        args: [arg.string()],
        run: (_ctx, s) => {
          events.push(s)
        },
      }),
    ],
    commands: [
      {
        type: "vote",
        code: "$record[$voteData[type] $authorID $voteData[bot] $isWeekend $voteData[query] $hasVoted $lastVote]",
      },
    ],
  })
  await ext.setup?.(client)
  cleanups.push(() => ext.destroy(client))
  const address = ext.topgg.server?.address()
  const port = typeof address === "object" && address ? address.port : 0
  const post = (body: unknown, headers: Record<string, string> = { authorization: AUTH }, path = "/topgg") =>
    fetch(`http://localhost:${port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    })
  const exec = async (code: string, user = "42") =>
    run(compile(code, client.registry), {
      data: {
        client,
        container: new Container(),
        message: { id: "m", channel_id: "c", author: { id: user } },
        args: [],
      },
    })
  return { fake, ext, topgg: ext.topgg, client, events, errors, post, exec, port }
}

const vote = { bot: BOT, user: "42", type: "upvote", isWeekend: true, query: "?from=site&ref=x" }

describe("webhook", () => {
  test("an authorized vote runs the vote command and stores the vote time", async () => {
    const t = await setup()
    const before = Date.now()
    const res = await t.post(vote)
    expect(res.status).toBe(200)
    await until(() => t.events.length === 1)
    const [type, user, bot, weekend, query, voted, last] = t.events[0]?.split(" ") ?? []
    expect([type, user, bot, weekend, voted]).toEqual(["upvote", "42", BOT, "true", "true"])
    expect(JSON.parse(query ?? "")).toEqual({ from: "site", ref: "x" })
    expect(Number(last)).toBeGreaterThanOrEqual(before)
    expect(await t.client.baseStore.get("topgg:vote:42")).toBeNumber()
    expect(t.fake.calls).toHaveLength(0)
    expect(t.errors).toEqual([])
  })

  test("a wrong or missing Authorization is refused and runs nothing", async () => {
    const t = await setup()
    expect((await t.post(vote, { authorization: "nope" })).status).toBe(401)
    expect((await t.post(vote, {})).status).toBe(401)
    expect((await t.post(vote, { authorization: `${AUTH}x` })).status).toBe(401)
    await Bun.sleep(20)
    expect(t.events).toEqual([])
    expect(await t.client.baseStore.get("topgg:vote:42")).toBeUndefined()
  })

  test("other methods, paths, bodies and sizes", async () => {
    const t = await setup()
    expect((await fetch(`http://localhost:${t.port}/topgg`)).status).toBe(405)
    expect((await t.post(vote, { authorization: AUTH }, "/other")).status).toBe(404)
    expect((await t.post("{nope", { authorization: AUTH })).status).toBe(400)
    expect((await t.post({ user: "42", type: "boost" })).status).toBe(400)
    expect((await t.post({ user: "42", type: "upvote", pad: "x".repeat(70_000) })).status).toBe(413)
    expect(t.events).toEqual([])
  })

  test("test votes run the event without counting as a vote", async () => {
    const t = await setup()
    expect((await t.post({ ...vote, type: "test", isWeekend: false, query: "" })).status).toBe(200)
    await until(() => t.events.length === 1)
    expect(t.events[0]).toStartWith("test 42 ")
    expect(await t.client.baseStore.get("topgg:vote:42")).toBeUndefined()
  })

  test("v1 signed webhooks: a valid signature is accepted, a bad or stale one is refused", async () => {
    const secret = "whs_abc"
    const t = await setup({ webhook: { port: 0, authorization: secret, path: "/votes" } })
    const body = JSON.stringify({
      type: "vote.create",
      data: {
        weight: 2,
        query: { ref: "y" },
        user: { platform_id: "77" },
        project: { platform_id: BOT },
      },
    })
    const sign = (time: number, raw = body) =>
      `t=${time},v1=${createHmac("sha256", secret).update(`${time}.${raw}`).digest("hex")}`
    const now = Math.floor(Date.now() / 1000)
    expect((await t.post(body, { "x-topgg-signature": sign(now) }, "/votes")).status).toBe(200)
    await until(() => t.events.length === 1)
    expect(t.events[0]).toStartWith(`upvote 77 ${BOT} true {"ref":"y"}`)
    expect((await t.post(body, { "x-topgg-signature": sign(now - 600) }, "/votes")).status).toBe(401)
    expect((await t.post(body, { "x-topgg-signature": sign(now, `${body} `) }, "/votes")).status).toBe(401)
    expect((await t.post(body, { authorization: secret }, "/votes")).status).toBe(401)
    expect(t.events).toHaveLength(1)
  })

  test("v1 deliveries run once: a retry with the same vote ID or a replayed signature is a no-op", async () => {
    const secret = "whs_abc"
    const t = await setup({ webhook: { port: 0, authorization: secret } })
    const sign = (time: number, raw: string) =>
      `t=${time},v1=${createHmac("sha256", secret).update(`${time}.${raw}`).digest("hex")}`
    const payload = (id?: string) =>
      JSON.stringify({ type: "vote.create", data: { id, user: { platform_id: "77" }, project: { platform_id: BOT } } })
    const now = Math.floor(Date.now() / 1000)
    const withId = payload("v-1")
    expect((await t.post(withId, { "x-topgg-signature": sign(now, withId) })).status).toBe(200)
    expect((await t.post(withId, { "x-topgg-signature": sign(now + 1, withId) })).status).toBe(200)
    const noId = payload()
    expect((await t.post(noId, { "x-topgg-signature": sign(now, noId) })).status).toBe(200)
    expect((await t.post(noId, { "x-topgg-signature": sign(now, noId) })).status).toBe(200)
    await until(() => t.events.length === 2)
    await Bun.sleep(20)
    expect(t.events).toHaveLength(2)
    expect((await t.post(noId, { "x-topgg-signature": sign(now + 2, noId) })).status).toBe(200)
    expect((await t.post(payload("v-2"), { "x-topgg-signature": sign(now, payload("v-2")) })).status).toBe(200)
    await until(() => t.events.length === 4)
  })

  test("handle refuses bodies over 64 KB, by Content-Length or while reading", async () => {
    const t = await setup()
    const big = JSON.stringify({ ...vote, pad: "x".repeat(70_000) })
    const sized = new Request("https://bot.test/topgg", { method: "POST", headers: { authorization: AUTH }, body: big })
    expect((await t.ext.handle(sized)).status).toBe(413)
    const stream = new ReadableStream({
      pull(c) {
        c.enqueue(new TextEncoder().encode("x".repeat(16_384)))
      },
    })
    const streamed = new Request("https://bot.test/topgg", {
      method: "POST",
      headers: { authorization: AUTH },
      body: stream,
      duplex: "half",
    } as RequestInit)
    expect((await t.ext.handle(streamed)).status).toBe(413)
    expect(t.events).toEqual([])
  })

  test("handle serves the same webhook as a Fetch handler", async () => {
    const t = await setup()
    const req = (auth: string) =>
      new Request("https://bot.test/anything", {
        method: "POST",
        headers: { authorization: auth },
        body: JSON.stringify(vote),
      })
    expect((await t.ext.handle(req("bad"))).status).toBe(401)
    expect((await t.ext.handle(req(AUTH))).status).toBe(200)
    await until(() => t.events.length === 1)
  })

  test("parseVote ignores other v1 events", () => {
    expect(parseVote({ type: "vote.delete", data: {} })).toBe("ignore")
    expect(parseVote(null)).toBeUndefined()
  })
})

describe("votes", () => {
  test("$hasVoted asks Top.gg once and caches the answer", async () => {
    const t = await setup({}, false)
    t.fake.voters.add("7")
    expect(await t.exec("$hasVoted[7] $hasVoted[7] $hasVoted")).toBe("true true false")
    expect(t.fake.calls.map((c) => c.path)).toEqual([`/bots/${BOT}/check?userId=7`, `/bots/${BOT}/check?userId=42`])
    expect(t.fake.calls[0]?.auth).toBe(TOKEN)
    expect(await t.exec("$hasVoted")).toBe("false")
    expect(t.fake.calls).toHaveLength(2)
  })

  test("a webhook vote makes $hasVoted true without asking Top.gg", async () => {
    const t = await setup()
    expect(await t.exec("$hasVoted")).toBe("false")
    await t.post(vote)
    await until(() => t.events.length === 1)
    t.fake.calls.length = 0
    expect(await t.exec("$hasVoted $isWeekend")).toBe(`true ${isWeekend()}`)
    expect(t.fake.calls).toHaveLength(0)
  })

  test("$lastVote is empty for a user who never voted", async () => {
    const t = await setup({}, false)
    expect(await t.exec("[$lastVote]")).toBe("[]")
  })

  test("$voteData only works in the vote event", async () => {
    const t = await setup({}, false)
    await expect(t.exec("$voteData[user]")).rejects.toThrow(/only be used in the vote event/)
  })
})

describe("stats", () => {
  test("$topggBot and $voteCount read the bot once a minute", async () => {
    const t = await setup({}, false)
    expect(await t.exec("$topggBot[username] $voteCount $voteCount[true] $topggBot[nope]$topggBot[constructor]")).toBe(
      "Defeat 120 7 ",
    )
    expect(t.fake.calls).toHaveLength(1)
    expect(t.fake.calls[0]?.path).toBe(`/bots/${BOT}`)
  })

  test("$postBotStats posts the given or cached counts", async () => {
    const t = await setup({}, false)
    await t.exec("$postBotStats[12;2]")
    expect(t.fake.stats).toEqual({ server_count: 12, shard_count: 2 })
    await expect(t.exec("$postBotStats")).rejects.toThrow(/above 0/)
    for (const id of ["1", "2", "3"]) t.client.cache.raw.guilds.set(id, { id } as never)
    await t.exec("$postBotStats")
    expect(t.fake.stats).toEqual({ server_count: 3, shard_count: 1 })
    await expect(t.exec("$postBotStats[1.5]")).rejects.toThrow(/whole number/)
  })

  test("$postBotStats is admin, off in sandbox mode", async () => {
    const ext = defeatTopgg({ token: TOKEN })
    const client = new DefeatClient({ token: DISCORD_TOKEN, extensions: [ext], sandbox: true })
    expect(() => compile("$postBotStats[1]", client.registry, { sandbox: true })).toThrow(/disabled in sandbox mode/)
    for (const code of ["$hasVoted", "$lastVote", "$voteCount", "$topggBot", "$isWeekend", "$voteData"])
      expect(() => compile(code, client.registry, { sandbox: true })).not.toThrow()
  })

  test("autopost posts the server count on unref'd timers that destroy clears", async () => {
    const t = await setup({ autopost: true }, false)
    const timers = (t.topgg as unknown as { timers: { hasRef(): boolean }[] }).timers
    expect(timers).toHaveLength(2)
    for (const timer of timers) expect(timer.hasRef()).toBe(false)
    expect(t.topgg.interval).toBe(1_800_000)
    await t.topgg.autopost()
    expect(t.fake.calls).toHaveLength(0)
    t.client.readyAt = Date.now()
    t.client.cache.raw.guilds.set("1", { id: "1" } as never)
    await t.topgg.autopost()
    expect(t.fake.stats).toEqual({ server_count: 1, shard_count: 1 })
    t.fake.rateLimit = true
    await t.topgg.autopost()
    expect(String(t.errors[0])).toMatch(/rate limited/)
    t.ext.destroy(t.client)
    expect(timers).toHaveLength(0)
    expect(defeatTopgg({ autopost: 1000 }).topgg.interval).toBe(60_000)
  })
})

describe("limits and errors", () => {
  test("a 429 blocks the token without asking again", async () => {
    const t = await setup({}, false)
    t.fake.rateLimit = true
    await expect(t.exec("$hasVoted[1]")).rejects.toThrow(/rate limited this token, try again in 3600s/)
    await expect(t.exec("$hasVoted[2]")).rejects.toThrow(/rate limited/)
    expect(t.fake.calls).toHaveLength(1)
  })

  test("stays under 60 requests a minute", async () => {
    const t = await setup({}, false)
    for (let i = 0; i < 55; i++) await t.exec(`$hasVoted[${i}]`)
    await expect(t.exec("$hasVoted[99]")).rejects.toThrow(/over 55 Top.gg requests a minute/)
    expect(t.fake.calls).toHaveLength(55)
  })

  test("a wrong token is a clear error and the token never shows", async () => {
    const t = await setup({ token: "wrong-token-value" }, false)
    const error = await t.exec("$voteCount").catch((e) => e)
    expect(String(error)).toMatch(/refused the token \(401\)/)
    expect(String(error)).not.toContain("wrong-token-value")
    expect(JSON.stringify(t.topgg.options)).not.toContain("wrong-token-value")
    expect(Bun.inspect(t.topgg)).not.toContain("wrong-token-value")
  })

  test("no token, no bot ID and bad options", async () => {
    const t = await setup({ token: "" }, false)
    await expect(t.exec("$hasVoted[1]")).rejects.toThrow(/needs token/)
    expect(t.topgg.botId).toBe(BOT)
    expect(defeatTopgg({ botId: "5" }).topgg.botId).toBe("5")
    expect(() => defeatTopgg({}).topgg.botId).toThrow(/pass botId/)
    expect(() => defeatTopgg({ webhook: { port: 0, authorization: "" } })).toThrow(/authorization/)
    expect(() => defeatTopgg({ webhook: { port: 1.5, authorization: "a" } })).toThrow(/port/)
    expect(() => defeatTopgg({ autopost: -1 })).toThrow(/autopost/)
  })

  test("Top.gg being down is a clear error", async () => {
    const ext = defeatTopgg({ token: TOKEN, api: "http://127.0.0.1:1" })
    const client = new DefeatClient({ token: DISCORD_TOKEN, extensions: [ext] })
    await ext.setup?.(client)
    await expect(ext.topgg.hasVoted("1")).rejects.toThrow(/Top.gg is unreachable/)
  })
})
