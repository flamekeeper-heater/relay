# Agent notes

The Flamekeeper internet relay: a Cloudflare Worker (`src/index.ts`) and one Durable Object per
board (`src/boardRoom.ts`). Read [README.md](README.md) for what it does and
[PROTOCOL.md](PROTOCOL.md) for the wire format.

## Commands

```bash
npm ci
npm test && npm run typecheck     # after every change
npm run types                     # after changing wrangler.jsonc
npx wrangler deploy --dry-run     # checks the bundle; deploys nothing
```

## Rules

- **The relay never reads what it forwards.** Frames on channels 1-3 pass through unchanged. Do not
  parse, store or log them.
- **Logs carry board ids, events, close codes and counts only.** Never frames, tokens, blobs,
  device tokens or client addresses. Invocation logs stay off in `wrangler.jsonc`.
- **The wire format is shared** with the firmware and the app. A change to a message, close code,
  limit or test vector in PROTOCOL.md is a protocol change: update PROTOCOL.md and the tests
  together, and say so in the commit message.
- **Backward compatibility is required.** The relay keeps working with boards and apps on any 1.x
  version. Its wire format, close codes, HTTP API and push registrations change only by adding: new
  opcodes, new close codes, new optional fields. Nothing that shipped is changed or removed.
- **Never deploy** (`wrangler deploy` or `wrangler secret put`) unless you are asked to: the routes
  in `wrangler.jsonc` are the official relay's.
- **No secrets in the repository.** APNs keys are Worker secrets; local ones go in `.dev.vars`,
  which git ignores.
- **Docs stay short.** README.md for people running the relay, PROTOCOL.md for the wire format. The
  code and its tests carry the details.

## Commit messages and comments

Commit messages and code comments use ASD-STE100 Simplified Technical English: short sentences
(20 words at most for an instruction, 25 for a description), active voice, simple tenses, one name
for one thing, no idiom, no contraction, no Latin abbreviation.

- **Header:** `topic: what changed`. One short line (72 characters at most), lowercase topic, verb
  in the past tense: `bluetooth: added a rate limit to passkey pairing`. Use a topic the log
  already has (`git log --format=%s | cut -d: -f1 | sort -u`) when one fits.
- **Body:** optional and short. No pronoun: "Added X", "Changed Y", "Fixed Z". Give the reason only
  when the change does not show it.
- **Nothing private or personal:** no person, role, approval or decision, no review, audit or
  ticket number from outside this repository, no branch name, no commit id.
- **Comments** tell what the code does now, or why. No history ("now", "no longer", "used to",
  "previously") and nothing about the change that added the line: that belongs in the commit
  message. Keep comments short and exact.
