import { DICTATION_SAMPLE_RATE, DictationResampler } from "./dictation-audio.js";

/** Sound still on its way to the page when the person stops, so the last word is not clipped. */
const TAIL_MS = 150;

export interface DictationCapture {
  /** Closes the microphone once the last samples have arrived. */
  stop(): Promise<void>;
}

export type StartDictationCapture = (
  onSamples: (samples: Float32Array) => void,
  /** The microphone went away by itself: unplugged, or taken by a phone call. */
  onEnded: () => void,
) => Promise<DictationCapture>;

/** Opens the microphone at 16 kHz mono. Rejects with the browser's own error when it is refused. */
export const startDictationCapture: StartDictationCapture = async (onSamples, onEnded) => {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 },
  });
  let context: AudioContext | undefined;
  const close = async () => {
    for (const track of stream.getTracks()) track.stop();
    if (context && context.state !== "closed") await context.close();
  };
  try {
    let source: MediaStreamAudioSourceNode;
    try {
      context = new AudioContext({ sampleRate: DICTATION_SAMPLE_RATE });
      source = context.createMediaStreamSource(stream);
    } catch {
      // Firefox will not mix sample rates: take the microphone's own and resample.
      await context?.close();
      context = new AudioContext();
      source = context.createMediaStreamSource(stream);
    }
    const resampler = context.sampleRate === DICTATION_SAMPLE_RATE ? null : new DictationResampler(context.sampleRate);
    await context.audioWorklet.addModule("/dictation-tap.js");
    const tap = new AudioWorkletNode(context, "dictation-tap");
    tap.port.onmessage = (event: MessageEvent<Float32Array>) => {
      onSamples(resampler ? resampler.push(event.data) : event.data);
    };
    // A node runs only while it leads to the output, so it leads there silently.
    const mute = context.createGain();
    mute.gain.value = 0;
    source.connect(tap).connect(mute).connect(context.destination);
    if (context.state === "suspended") await context.resume();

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
        await new Promise((resolve) => setTimeout(resolve, TAIL_MS));
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
};
