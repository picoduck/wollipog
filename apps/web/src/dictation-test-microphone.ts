import { DEFAULT_DICTATION_SETTINGS, type DictationView } from "@wollipog/protocol";
import type { ApiClient } from "./api.js";
import { DICTATION_SAMPLE_RATE } from "./dictation-audio.js";

/** What a person with a working personal key reads from the server. */
export const TEST_DICTATION_VIEW: DictationView = {
  settings: DEFAULT_DICTATION_SETTINGS,
  keys: { personal: true, organization: false, inUse: "personal" },
  canManageOrganizationKey: true,
};

type DictationMethods = Pick<ApiClient, "dictation" | "dictationTranscribe" | "dictationCleanUp">;

/**
 * A microphone and a dictation server for DOM tests, under the real recording code. `speak()` is a
 * second of voice; the transcript of each upload is the next of `transcripts`.
 */
export class TestMicrophone {
  /** What happened, in order: "open", "close", "transcribe", "clean up". Tests may add their own. */
  readonly log: string[] = [];
  readonly transcripts: string[] = [];
  /** Holds each opening until it resolves, as a permission prompt does. */
  opening: Promise<void> = Promise.resolve();
  /** Rejects the next openings with this. */
  refusal: Error | null = null;
  view: DictationView = TEST_DICTATION_VIEW;
  /** Holds cleanup until it resolves. */
  cleanup: Promise<void> = Promise.resolve();
  live = 0;
  private readonly restores: (() => void)[] = [];
  private hear: ((samples: Float32Array) => void) | null = null;

  readonly client: DictationMethods = {
    dictation: async () => this.view,
    dictationTranscribe: async () => {
      this.log.push("transcribe");
      return { text: this.transcripts.shift() ?? "" };
    },
    dictationCleanUp: async (transcript) => {
      this.log.push("clean up");
      await this.cleanup;
      return { text: transcript, cleaned: true };
    },
  };

  /** Replaces the page's audio interfaces; `navigator` is the test window's. */
  install(navigator: object): this {
    const microphone = this;
    this.define(navigator, "mediaDevices", {
      addEventListener() {},
      getUserMedia: async () => {
        await microphone.opening;
        if (microphone.refusal) throw microphone.refusal;
        microphone.log.push("open");
        microphone.live++;
        let live = true;
        const track = {
          addEventListener() {},
          stop() {
            if (!live) return;
            live = false;
            microphone.live--;
            microphone.log.push("close");
          },
        };
        return { getTracks: () => [track] };
      },
    });
    const node = { connect: (next: unknown) => next, gain: { value: 1 } };
    this.define(globalThis, "AudioContext", class {
      sampleRate = DICTATION_SAMPLE_RATE;
      state = "running";
      destination = node;
      audioWorklet = { addModule: async () => undefined };
      createMediaStreamSource() { return node; }
      createGain() { return node; }
      addEventListener() {}
      async close() { this.state = "closed"; }
    });
    this.define(globalThis, "AudioWorkletNode", class {
      port = { onmessage: null as ((event: { data: Float32Array }) => void) | null };
      constructor() { microphone.hear = (data) => this.port.onmessage?.({ data }); }
      connect(next: unknown) { return next; }
    });
    return this;
  }

  /** One second of voice, later transcribed as `transcript`. */
  speak(transcript: string): void {
    this.transcripts.push(transcript);
    this.hear?.(Float32Array.from({ length: DICTATION_SAMPLE_RATE }, (_, index) => 0.3 * Math.sin(index / 5)));
  }

  remove(): void {
    for (const restore of this.restores.splice(0).reverse()) restore();
  }

  private define(owner: object, name: string, value: unknown): void {
    const before = Object.getOwnPropertyDescriptor(owner, name);
    Object.defineProperty(owner, name, { configurable: true, writable: true, value });
    this.restores.push(() => {
      if (before) Object.defineProperty(owner, name, before);
      else Reflect.deleteProperty(owner, name);
    });
  }
}
