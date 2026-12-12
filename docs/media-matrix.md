# Attachments by vendor

What each vendor's sessions take natively, and where Somnio falls back. Code: `packages/server/src/media.ts`
(fallbacks), each driver's `media()` (native kinds), `cloud-images.ts` (repository route for cloud sessions).

Legend: **N** native · **T** transcript (Somnio's dictation engine) + file · **F** key frames as images + transcript + file ·
**P** file placed (`<cwd>/.somnio/attachments/`, git-ignored, path in the message) · **R** pushed to the
repository under `refs/somnio/attachments/*`, fetched by the cloud agent and removed when the turn ends ·
**E** embedded resource (ACP `embeddedContext`), with the file also placed.

Source of each row: **live** = checked here against the real CLI and model (Dec 2026); **caps** = the
CLI's own ACP `initialize` answer checked here; **docs** = vendor docs only (not installed here).

## Local sessions

| Vendor | Route | Image | Audio | Video | PDF | Other file | Source |
|---|---|---|---|---|---|---|---|
| Claude Code | Agent SDK | N | T | F | N (document block) | P | live: PDF read via document block |
| Codex | `codex app-server` | N | T | F | P | P | schema 0.177.1 (has `localAudio`, not used yet, see below) |
| Gemini CLI 0.73 | ACP | N | N | E | E | E | live: audio (speech), PDF and video embedded all reached the model |
| OpenCode 1.19.6 | ACP | N | T | E | E | E | live (OpenRouter, gemini-3-flash): PDF and video embedded worked, audio block dropped (no `audio` cap) |
| OpenRouter (OpenCode) | ACP | N | T | E | E | E | as OpenCode; whether the model reads PDF or video depends on the model |
| Grok Build | ACP | N | T | E | E | E | caps: image, embeddedContext |
| Kimi Code 2.9.1 | ACP | N | T | E | E | E | caps: image, embeddedContext |
| Antigravity | ACP | caps decide | | | | | not installed here: Somnio follows its `promptCapabilities` |
| Copilot, Qwen, Cursor, Kiro, goose | ACP | caps decide | | | | | docs: image yes for all; audio and embedded per their `initialize` answer |

Every ACP agent gets exactly what its `initialize` answer says it takes (image, audio, embeddedContext);
nothing is hard-coded per vendor. Kinds it doesn't take go through T, F or P.

## Cloud sessions

| Vendor | Image | Audio | Video | PDF / file | Source |
|---|---|---|---|---|---|
| Claude Code (`--cloud`) | N (image blocks via the session events API, PR #174) else R | T + R | F (frames as image blocks) + R | R | tests with fakes; #174 |
| Codex cloud (`exec --cloud -i`) | N (`-i`) | T + R | frames via `-i` + T + R | R | tests with fakes |
| Antigravity remote agent, any typed-into cloud screen | R | T + R | T + R | R | tests with fakes |
| Any ACP agent in a Claude cloud container (relay, #181) | R | T + R | T + R | R | same route as above; the relayed agent fetches the ref in its container |

The cloud has no access to this computer's files, so a cloud driver places files itself (R). The
text fallbacks (transcripts, frames) run here first. Agents relayed into a Claude cloud container (#181) take the same route: the
relay passes text, so their attachments go through the repository.

## Dictation

Dictation is in the composer for every session, local or cloud, of every vendor: it writes text into
the draft before sending, so no vendor sees audio. Engines: OpenAI, Groq, Gemini, OpenRouter keys, or a
local whisper (`voice.ts`). The new voice note (+ menu) records audio as an attachment instead,
delivered natively (Gemini) or as T.

## Sizes and order

- A large local file comes from the desktop app by its path. The server reads it before the driver gets it;
  Codex opens a local image itself (`localImage`), and a cloud driver reads it when it pushes it.
- A file above what the vendor takes natively goes as **P** (or **R**): 20 MB by default, PDFs for Claude
  24 MB (a request holds 32 MB with base64), images for a Claude cloud session 5 MB.
- A file that can't be read is an error on that attachment; the rest of the message still goes.
- While a message's attachments are being prepared, later messages wait behind it. Stop cancels the ones
  not yet sent; if the session restarts meanwhile, the transcript says the message was not sent.
- Once sent, the session file keeps images to show and, of every other kind, the name, size and path only.

## Follow-ups

- Codex: try the app-server's `localAudio` input once Codex credentials are available here, and switch
  audio to N for models that take it.
- Embedded resources: per-model checks (a text-only model behind OpenCode/OpenRouter ignores a PDF; the
  placed file stays its route). Consider extracting PDF text as an extra fallback.
- Playback of a sent voice note in the transcript (today: icon, transcript as tooltip).
- Verify Antigravity, Copilot, Qwen, Cursor, Kiro, goose `promptCapabilities` on the person's machine.
