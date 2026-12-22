import type { Page, Route } from "@playwright/test";
import {
  DEFAULT_DICTATION_SETTINGS,
  type DictationErrorBody,
  type DictationView,
} from "../../../packages/protocol/src/dictation.js";

export interface DictationServer {
  /** What each upload is transcribed as. */
  transcript: string;
  /** What cleanup returns, or null for the transcript as sent. */
  cleaned: string | null;
  /** Answers every transcription, or every cleanup, with this error. */
  failTranscription: DictationErrorBody | null;
  failCleanup: DictationErrorBody | null;
  /** Holds cleanups until it resolves. */
  cleanup: Promise<void>;
  /** The recordings received. */
  uploads: Buffer[];
}

const ERROR_STATUS = 502;

/** Voice dictation's server side, with a key saved unless `key` is false. */
export async function stubDictationServer(page: Page, { key = true }: { key?: boolean } = {}): Promise<DictationServer> {
  const server: DictationServer = {
    transcript: "fix the sidebar", cleaned: null, failTranscription: null, failCleanup: null,
    cleanup: Promise.resolve(), uploads: [],
  };
  const view: DictationView = {
    settings: DEFAULT_DICTATION_SETTINGS,
    keys: { personal: key, organization: false, inUse: key ? "personal" : null },
    canManageOrganizationKey: true,
  };
  const answer = (route: Route, error: DictationErrorBody | null, value: unknown) =>
    route.fulfill(error ? { status: ERROR_STATUS, json: error } : { json: value });
  await page.route("**/api/dictation", (route) => route.fulfill({ json: view }));
  await page.route("**/api/dictation/transcriptions", async (route) => {
    server.uploads.push(route.request().postDataBuffer() ?? Buffer.alloc(0));
    await answer(route, server.failTranscription, { text: server.transcript });
  });
  await page.route("**/api/dictation/cleanups", async (route) => {
    const { transcript } = route.request().postDataJSON() as { transcript: string };
    await server.cleanup;
    await answer(route, server.failCleanup, { text: server.cleaned ?? transcript, cleaned: true });
  });
  return server;
}

interface FakeMicrophone { log: string[]; speak: (seconds: number) => void }

/**
 * A microphone that hears only what `speak` says, at once, so a test need not talk for as long as a
 * recording lasts. Everything after the audio worklet is the app's own.
 */
export async function fakeMicrophone(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const log: string[] = [];
    let hear: ((samples: Float32Array) => void) | null = null;
    Object.assign(window, {
      fakeMicrophone: {
        log,
        speak(seconds: number) {
          // Voice, then a pause, where a long recording is cut and sent.
          const voice = Math.round(seconds * 16_000);
          hear?.(Float32Array.from({ length: voice + 16_000 }, (_, index) => index < voice ? 0.3 * Math.sin(index / 5) : 0));
        },
      },
    });
    navigator.mediaDevices.getUserMedia = async () => {
      log.push("open");
      const { stream } = new AudioContext().createMediaStreamDestination();
      for (const track of stream.getTracks()) {
        const stop = track.stop.bind(track);
        track.stop = () => { log.push("close"); stop(); };
      }
      return stream;
    };
    window.AudioWorkletNode = class extends GainNode {
      port = { onmessage: null as ((event: { data: Float32Array }) => void) | null };
      constructor(context: BaseAudioContext) {
        super(context);
        hear = (data) => this.port.onmessage?.({ data });
      }
    } as unknown as typeof AudioWorkletNode;
  });
}

type WithFakeMicrophone = Window & { fakeMicrophone: FakeMicrophone };

/** Says something this long into the open microphone. Past 12 seconds it is sent while still recording. */
export const speak = (page: Page, seconds = 2) =>
  page.evaluate((length) => { (window as unknown as WithFakeMicrophone).fakeMicrophone.speak(length); }, seconds);

/** "open" and "close", in order. */
export const microphoneLog = (page: Page) =>
  page.evaluate(() => (window as unknown as WithFakeMicrophone).fakeMicrophone.log.slice());
