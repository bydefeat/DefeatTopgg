import assert from "node:assert/strict"
import { DefeatClient } from "@bydefeat/defeatscript"
import { defeatTopgg, definitions, TOPGG_EVENTS } from "../dist/index.js"

const ext = defeatTopgg({ token: "t", webhook: { port: 0, authorization: "secret" } })
const client = new DefeatClient({ token: "t", extensions: [ext] })
const names = new Set(client.registry.names())
for (const name of ["$hasVoted", "$lastVote", "$voteCount", "$topggBot", "$postBotStats", "$isWeekend", "$voteData"])
  assert.ok(names.has(name), name)
assert.deepEqual(TOPGG_EVENTS, ["vote"])
assert.equal(definitions().name, "@bydefeat/defeat.topgg")
await ext.setup(client)
const port = ext.topgg.server.address().port
const post = (authorization) =>
  fetch(`http://localhost:${port}/topgg`, {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({ bot: "1", user: "2", type: "test", isWeekend: false }),
  })
assert.equal((await post("nope")).status, 401)
assert.equal((await post("secret")).status, 200)
ext.destroy(client)
console.log(`${"Deno" in globalThis ? `deno ${Deno.version.deno}` : `node ${process.version}`} smoke ok`)
