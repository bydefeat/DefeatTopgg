<p align="center">
  <img src=".github/icon.svg" alt="DefeatTopgg" width="128" height="128">
</p>

<h1 align="center">@bydefeat/defeat.topgg</h1>

<p align="center">
  <a href="https://top.gg">Top.gg</a> votes and stats for <a href="https://github.com/bydefeat/DefeatScript">DefeatScript</a>.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.topgg"><img alt="npm version" src="https://img.shields.io/npm/v/%40bydefeat%2Fdefeat.topgg?style=for-the-badge&labelColor=18181b&color=ff3366&logo=npm&label=npm"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/github/license/bydefeat/DefeatTopgg?style=for-the-badge&labelColor=18181b&color=71717a"></a>
  <a href="https://discord.defeat.vn"><img alt="Discord" src="https://img.shields.io/badge/Discord-Join%20us-5865F2?style=for-the-badge&labelColor=18181b&logo=discord&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://docs.defeat.vn/defeat-topgg">Documentation</a> ·
  <a href="https://www.npmjs.com/package/@bydefeat/defeat.topgg">npm</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

- A vote webhook that checks Top.gg's secret and runs your `vote` commands: thank the user, give a reward, log it.
- `$hasVoted` for vote-locked commands, answered from the last webhook vote when it can, from Top.gg otherwise.
- The server count posted for you every 30 minutes, or with `$postBotStats`.
- The bot's votes and page from `$voteCount` and `$topggBot`.
- Stays under Top.gg's rate limit, so the token is not blocked for an hour.
- No dependencies. Works on Bun, Node 22.13+ and Deno 2.

## Install

```sh
bun add @bydefeat/defeatscript @bydefeat/defeat.topgg
```

## Top.gg setup

1. On [Top.gg](https://top.gg), open your bot's page, then **Edit → Webhooks & API** (or **Integrations & API**).
2. Copy the **API token**: it is the `token` option.
3. Set the **Webhook URL** to `https://your-host/topgg` and the **Authorization** to a long random secret: it is `webhook.authorization`. Press **Test** to send a `test` vote.

The extension speaks plain HTTP, so put a reverse proxy (Caddy, nginx), Cloudflare Tunnel or ngrok in front of it for HTTPS.

## Quick start

```ts
import { DefeatClient } from "@bydefeat/defeatscript"
import { defeatDB } from "@bydefeat/defeat.db"
import { defeatTopgg } from "@bydefeat/defeat.topgg"

const client = new DefeatClient({
  token: process.env.TOKEN!,
  prefixes: ["!"],
  extensions: [
    defeatDB({ url: process.env.DATABASE_URL!, variables: { coins: 0 } }),
    defeatTopgg({
      token: process.env.TOPGG_TOKEN!,
      webhook: { port: 3000, authorization: process.env.TOPGG_WEBHOOK_SECRET! },
      autopost: true,
    }),
  ],
  commands: [
    {
      type: "vote",
      code: "$incrementVar[user;coins;$if[$isWeekend;200;100]]$sendMessage[123456789012345678;<@$authorID> voted, thank you!]",
    },
    { name: "daily", code: "$onlyIf[$hasVoted;Vote first: https://top.gg/bot/$clientID/vote]Here is your reward." },
    { name: "votes", code: "$voteCount votes, $voteCount[true] this month" },
  ],
})
await client.login()
```

Vote times live in the client's store. Without a store such as [DefeatDB](https://github.com/bydefeat/DefeatDB) they are kept in memory and lost on restart; `$hasVoted` then asks Top.gg instead.

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `token` | | The Top.gg API token. Needed by every function but `$lastVote`, `$isWeekend` and `$voteData`. It is never logged or put in an error. |
| `botId` | the bot | The bot's ID on Top.gg. By default it is read from the Discord token. |
| `webhook.port` | | Serves the webhook on this port with `node:http`. Leave it out to mount it yourself. |
| `webhook.path` | `/topgg` | The webhook's path. |
| `webhook.authorization` | required with `webhook` | The secret set on Top.gg. A secret that starts with `whs_` (Top.gg's v1 webhooks) checks the `x-topgg-signature` HMAC and its timestamp instead of the `Authorization` header. |
| `autopost` | `false` | `true` posts the server and shard count 1 minute after setup and then every 30 minutes; a number sets the interval in milliseconds (at least 60000). Nothing is posted before the bot is ready. |
| `api` | `https://top.gg/api` | The API address, for tests. |

### Mounting it yourself

`defeatTopgg()` returns the extension with `handle`, a Fetch handler (`Request` to `Response`), and `listener`, a `node:http` one. Both take the webhook on any path. Mount them before a body parser: the signature needs the raw body.

```ts
const topgg = defeatTopgg({ token, webhook: { authorization: secret } })

app.post("/topgg", topgg.listener)
Bun.serve({ port: 3000, fetch: topgg.handle })
Deno.serve({ port: 3000 }, topgg.handle)
```

Only one process needs to serve the webhook. Other processes sharing the same store see the votes in `$hasVoted` and `$lastVote`, but only the serving one runs the `vote` event.

## Functions

Arguments with `?` are optional. An empty `user` means the user of the command or event.

| Function | |
| --- | --- |
| `$hasVoted[user?]` | whether the user voted in the last 12 hours. A vote seen by the webhook answers at once; otherwise Top.gg is asked and the answer kept for a minute. |
| `$lastVote[user?]` | when the webhook last saw the user's upvote, in milliseconds, or nothing |
| `$voteCount[monthly?]` | the bot's votes, all time, or this month with `true` |
| `$topggBot[property?]` | the bot's Top.gg page: `username`, `points`, `monthlyPoints`, `server_count`, `shard_count`, `tags`, `prefix`, `shortdesc`, `invite`, `vanity`, ... Without a property, all of it as JSON. Kept for a minute. |
| `$postBotStats[server count?;shard count?]` | posts the counts. By default the servers in the cache and the shards of the client. **admin** |
| `$isWeekend` | whether votes count double: Friday to Sunday, UTC. In the vote event, what Top.gg sent. |
| `$voteData[property?]` | in the vote event, `user`, `bot`, `type`, `isWeekend` or `query`; without a property, all of it as JSON |

## Events

| Event | When | `$event` |
| --- | --- | --- |
| `vote` | Top.gg sent a vote to the webhook | `user`, `user_id`, `bot`, `type` (`upvote`, or `test` from the **Test** button), `isWeekend`, `query` (the query string of the vote page, as an object) |

`$authorID` is the voter. The event has no channel, so its output is not sent anywhere: use `$sendMessage` or `$sendDM`. A `test` vote runs the event but is not stored, so it does not count for `$hasVoted`.

The webhook answers `200` once the vote is stored, so Top.gg does not send it again. It answers `401` to a wrong secret, `400` to a body that is not a vote and `413` to one over 64 KB. A signed v1 delivery runs once: a retry with the same vote ID, or a replay of the same signature, is answered `200` without running the event.

## Rate limits

Top.gg allows 60 requests a minute on the bot API and blocks the token for an hour past it. The extension sends at most 55 a minute and fails the rest with a clear error. After a `429` it does not ask again until Top.gg's wait is over. Vote checks and the bot are cached for a minute, and the webhook keeps `$hasVoted` from asking at all for 12 hours after a vote.

## Development

```sh
bun test
bun run typecheck
bun run lint
bun run build && bun run smoke
```

## License

[LGPL-3.0-or-later](LICENSE): the GNU Lesser General Public License, version 3 or (at your option) any later version. It adds permissions to the GNU General Public License version 3, in [COPYING](COPYING).
