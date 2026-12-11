# Dictation cleanup: models compared (2026-12-11)

Dictation runs in two steps. While you speak, the audio since the last pause is transcribed
again about once a second (`voice.transcribe` with `partial`, cloud engines only), so the text in
the composer is revised as more audio comes in. When you stop, the whole recording is transcribed
once more and the **Dictation cleanup** helper automation rewrites it: filler words and speech
habits out, spoken corrections applied, lists and paragraphs inferred, spoken formatting carried
out, the language kept as spoken. Both steps get a spelling list (Somnio, Claude, Codex... plus
Settings > Dictation words), which fixed "Somnio" heard as "Sonnet"/"Somnia" and "Claude" as "Cloud".

## Cleanup models

Five raw transcripts (three Portuguese from real use, one English, one Portuguese question that
must not be answered), the prompt in `packages/protocol/src/helper-automations.ts`, judged by hand.

| Model | Latency (each) | Cost / 5 calls | Result |
| --- | --- | --- | --- |
| `nvidia/nemotron-3-ultra-550b-a55b:free` | 0.9-2 s (one run 6 s) | free | Kept every sentence and the language, made lists from spoken and implied enumerations, fixed names. **Default.** |
| `gemini-4-argon` (Gemini API, thinking off) | 3-5 s | ~$0.002 | Best: also turned a run-on request into a numbered list. Too slow for the default; pick it in Settings. |
| `deepseek/deepseek-v4.1-flash` | 0.5-1 s | $0.0005 | Clean and fast, formats explicit lists only. Second in line. |
| `gemini-flash-lite-latest` (Gemini API) | 0.5-0.6 s | ~$0.0001 | Dropped the sentence around a list. |
| `openai/gpt-6-luna` (same model as Codex's plan Luna) | 0.6-1.8 s | $0.0004 | Dropped "1, 2" and wrote "uma lista" instead. |
| `qwen/qwen3.7-flash` | 0.9-1.2 s | $0.0001 | Left fillers and misheard names. |
| `nvidia/nemotron-3.5-super-vl:free` | 0.4-3 s | free | Dropped whole sentences. |
| `nvidia/nemotron-3-nano-30b-a3b` | 0.6-1.1 s | $0.0002 | Translated Portuguese into English. |
| `anthropic/claude-haiku-5.5` (same as Claude's plan Haiku) | 0.7-0.9 s | - | Translated one Portuguese sample into English. |
| `minimax/minimax-m3.1-flash`, `google/gemma-4-31b-it:free` | - | - | Reasoning can't be turned off / rate-limited upstream. |

No model specialised in dictation cleanup is offered on OpenRouter or the Gemini API; AssemblyAI's
Dictation API bundles transcription and a rewrite pass but needs its own key. Codex's plan models
were not run directly (no Codex sign-in in the cloud test box); Luna was tried through OpenRouter.

Order "Automatic" uses: the free model (when free models are on), the paid fast OpenRouter list,
Gemini Flash Lite; the plan CLIs only when none of those is set up (or picked by hand). Each route
gets 4 s plus 20 ms per character before the next one is tried; a slow route is not benched for
the other automations.
