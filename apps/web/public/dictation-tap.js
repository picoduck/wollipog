/* Voice dictation's AudioWorklet: hands each block of microphone samples to the page. It is a file
 * of its own because the app's content policy runs scripts from its own origin only, never blob:. */
class DictationTap extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor("dictation-tap", DictationTap);
