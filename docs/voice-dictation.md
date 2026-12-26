# Voice Dictation

The mic in a session's message, and in a question answered in words, records speech, has it
transcribed, has a language model clean it up, and adds the text to the draft. Nothing is sent to
the agent until you send it.

Both steps run on [OpenRouter](https://openrouter.ai) and need an OpenRouter API key. Without one
the mic is red and crossed out, and pressing it says what is missing. Nothing is recorded until
Wollipog knows there is a key.

## Setting It Up

Open **Settings › Behavior › Voice Dictation**.

| Setting | What It Does |
| --- | --- |
| OpenRouter API Key | Yours, or one for everyone in the organization. |
| Transcription Model | Turns speech into words. |
| Cleanup Model | Removes filler words and false starts, and adds punctuation, paragraphs and lists. Off adds the words as they were transcribed. |
| Language | Detected by default. Choose one if yours is often mistaken for another. |
| Vocabulary | Names and terms to spell exactly, one per line: up to 100 terms and 2,000 characters. |
| Test Dictation | Sends a short bundled recording through your key and models. |

The settings belong to your account and follow you to every browser. Both model lists show the ones
that did best in testing, with the default first. **Other Model…** takes any OpenRouter model ID,
which is checked against OpenRouter's catalog when you save it.

### Whose Key Is Used

- **Only Me:** used by your own dictation and nobody else's.
- **Everyone in This Organization:** used by each member who has no key of their own. Its
  OpenRouter account pays for them. Only an organization owner or admin can save, replace or delete
  it.

Your own key is always used before the organization's. To limit what a shared key can spend, set a
credit limit on it in OpenRouter.

## Dictating

- Tap the mic to start and again to stop, or hold it and release. Enter and Space work on the
  focused mic, and Escape stops.
- Sending, or moving to the next question, while the mic is on ends the recording and sends nothing.
  Read the text, then send it.
- Discard (the ✕) drops the recording and its words.
- A phone call, another app taking the microphone, or unplugging it ends the recording and keeps
  what was said.
- Reloading or closing the page loses speech that has not reached the draft yet.
- A recording stops after 10 minutes and keeps what was said.
- Leaving the session ends the recording. The text still goes to the draft it was started in, even
  when that draft is no longer on screen. If the draft is gone, or was an edit of a queued message,
  a notice offers the text instead.

When something goes wrong, the words come first:

- If cleanup fails, or drops the mark of a gap, the transcript is added as it was heard, with a
  notice.
- If part of the recording can't be transcribed, `[…]` marks the gap. That part can't be tried again.
- If none of it can, or the model hears no words in it, a notice keeps the recording and offers Try
  Again until you dismiss it or reload the page. You can choose another model first.

A question marked secret has no mic: its answer never goes to a model.

## Where It Works

Browsers record only on a secure address, so open Wollipog over HTTPS or on `localhost`. See
[Headless Deployment](./headless-deployment.md) for Tailscale Serve and reverse proxies. The desktop
app can't record yet; its mic says so.

## What Is Sent and Kept

The browser sends audio and text only to your Wollipog control plane, which calls OpenRouter with
the key. OpenRouter passes them to the provider of the model you chose, under your OpenRouter
account's privacy settings.

- **Audio** goes out in pieces of up to 18 seconds while you speak. Silent pieces are not sent.
- **Text** goes to the cleanup model as one transcript, with your vocabulary.
- **Wollipog keeps neither.** Audio is held in the browser's memory until it is transcribed. The
  control plane logs the model, sizes, duration, cost and outcome of each request, never its content.
- **Keys** are stored on the control plane, one file each in `<database file>.dictation-keys/`,
  readable only by the account that runs it. They are never sent to a browser, a runner or an agent.
  They are not in the database, so a database backup doesn't hold them: after restoring one on
  another host, enter the key again.

Only signed-in people can use the dictation routes. Runner and agent credentials are refused.

## For Contributors

| Part | Where |
| --- | --- |
| Settings, model lists, error codes | `packages/protocol/src/dictation.ts` |
| Routes, limits, key choice | `apps/control-plane/src/dictation-route.ts`, `dictation-keys.ts` |
| OpenRouter calls | `apps/control-plane/src/openrouter-dictation.ts` |
| Cleanup instructions | `apps/control-plane/src/dictation-instructions.ts` |
| Recording and pieces | `apps/web/src/dictation-capture.ts`, `dictation-audio.ts`, `public/dictation-tap.js` |
| Retries, delivery, notices | `apps/web/src/dictation-job.ts`, `dictation-store.ts`, `components/DictationNotices.tsx` |

A recording belongs to the page (`dictationStore`), not to a component, and each draft it can write
to has a name. A component offers its drafts with `useDictationTargets`; finished text goes to the
draft it was started in or to a notice, never to another draft.

The browser tests stub the server and the microphone (`apps/web/e2e/dictation-fixture.ts`). No test
calls OpenRouter. After changing the instructions or a default model, compare the results on real
recordings.
