import { DICTATION_SAMPLE_RATE, DictationResampler } from "./dictation-audio.js";

/** Sound recorded before the person stopped may still be on its way to the page for this long. */
const DRAIN_MS = 150;
/** An open microphone that still gives no sound after this is closed again. */
const START_LIMIT_MS = 10_000;

export interface DictationCapture {
  /** Closes the microphone at once, and resolves when the sound it had recorded has arrived. */
  stop(): Promise<void>;
}

export type StartDictationCapture = (
  onSamples: (samples: Float32Array) => void,
  /** The microphone went away by itself: unplugged, or taken by a phone call. */
  onEnded: () => void,
  /** Closes the microphone at once if the person stops before it is ready. */
  signal: AbortSignal,
) => Promise<DictationCapture>;

/** Opens the microphone at 16 kHz mono. Rejects with the browser's own error when it is refused. */
export const startDictationCapture: StartDictationCapture = async (onSamples, onEnded, signal) => {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  });
  let context: AudioContext | undefined;
  // Not awaited: a browser slow to close its audio must not hold up the words.
  const release = (audio: AudioContext | undefined) => {
    if (audio && audio.state !== "closed") void audio.close().catch(() => undefined);
  };
  const closeMicrophone = () => { for (const track of stream.getTracks()) track.stop(); };
  const close = () => {
    closeMicrophone();
    release(context);
  };
  let limit: ReturnType<typeof setTimeout> | undefined;
  let cancel = () => undefined as void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel = () => {
      close();
      reject(new DOMException("Dictation ended before the microphone was ready.", "AbortError"));
    };
    limit = setTimeout(() => reject(new DOMException("The microphone did not start in time.", "TimeoutError")), START_LIMIT_MS);
  });
  cancelled.catch(() => undefined);
  signal.addEventListener("abort", cancel);
  try {
    signal.throwIfAborted();
    let source: MediaStreamAudioSourceNode;
    try {
      context = new AudioContext({ sampleRate: DICTATION_SAMPLE_RATE });
      source = context.createMediaStreamSource(stream);
    } catch {
      // Firefox will not mix sample rates: take the microphone's own and resample.
      release(context);
      context = new AudioContext();
      source = context.createMediaStreamSource(stream);
    }
    const resampler = context.sampleRate === DICTATION_SAMPLE_RATE ? null : new DictationResampler(context.sampleRate);
    await Promise.race([context.audioWorklet.addModule("/dictation-tap.js"), cancelled]);
    const tap = new AudioWorkletNode(context, "dictation-tap");
    tap.port.onmessage = (event: MessageEvent<Float32Array>) => {
      onSamples(resampler ? resampler.push(event.data) : event.data);
    };
    // A node runs only while it leads to the output, so it leads there silently.
    const mute = context.createGain();
    mute.gain.value = 0;
    source.connect(tap).connect(mute).connect(context.destination);
    if (context.state === "suspended") await Promise.race([context.resume(), cancelled]);
    signal.throwIfAborted();

    let stopping = false;
    const ended = () => { if (!stopping) onEnded(); };
    for (const track of stream.getTracks()) track.addEventListener("ended", ended);
    const live = context;
    // Safari says "interrupted" when a call takes the microphone; it is not in the DOM typings.
    live.addEventListener("statechange", () => { if (live.state !== "running") ended(); });
    return {
      stop: async () => {
        if (stopping) return;
        stopping = true;
        closeMicrophone();
        await new Promise((resolve) => setTimeout(resolve, DRAIN_MS));
        release(live);
      },
    };
  } catch (error) {
    close();
    throw error;
  } finally {
    clearTimeout(limit);
    signal.removeEventListener("abort", cancel);
  }
};
