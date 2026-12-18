# Changelog

## 1.0.0

First stable release. Needs `@bydefeat/defeatscript` 1.6.0 or later (a peer dependency).

- A vote webhook on `port` with `node:http`, or mounted anywhere with `handle(Request)` and `listener(req, res)`. It checks the `Authorization` header in constant time, or the `x-topgg-signature` HMAC when the secret starts with `whs_` (Top.gg's v1 webhooks), and refuses bodies over 64 KB, also when `handle` reads a streamed body. A v1 delivery runs once: a retry with the same vote ID, or a replayed signature, is answered `200` without running the event again.
- The `vote` event, with `user`, `bot`, `type` (`upvote` or `test`), `isWeekend` and `query`. The time of each upvote is kept in the client's store.
- `$hasVoted`, `$lastVote`, `$voteCount`, `$topggBot`, `$postBotStats`, `$isWeekend` and `$voteData`.
- `autopost` posts the server and shard count every 30 minutes, on timers that do not keep the process alive.
- Stays under Top.gg's 60 requests a minute, stops asking after a `429` until the wait is over, and caches vote checks and the bot for a minute. `$postBotStats` is `admin`, so it is off in sandbox mode.
