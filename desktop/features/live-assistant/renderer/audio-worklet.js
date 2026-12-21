class MicCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Int16Array(320);
    this.used = 0;
    this.enabled = false;
    this.port.onmessage = ({ data }) => {
      this.enabled = data === true;
      this.used = 0;
    };
  }
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (!this.enabled || !channel) return true;
    for (const value of channel) {
      const sample = Math.max(-1, Math.min(1, value));
      this.buffer[this.used++] = sample < 0 ? sample * 32768 : sample * 32767;
      if (this.used === 320) {
        this.port.postMessage(this.buffer.buffer, [this.buffer.buffer]);
        this.buffer = new Int16Array(320);
        this.used = 0;
      }
    }
    return true;
  }
}

class SpeechPlayback extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = new Int16Array(72000);
    this.read = 0;
    this.size = 0;
    this.started = false;
    this.final = false;
    this.duck = false;
    this.port.onmessage = ({ data }) => {
      if (data === 'flush') {
        this.read = this.size = 0;
        this.started = this.final = this.duck = false;
        this.port.postMessage({ type: 'drained' });
      } else if (data === 'final') this.final = true;
      else if (data === 'duck') this.duck = true;
      else if (data === 'restore') this.duck = false;
      else if (data instanceof ArrayBuffer && data.byteLength % 2 === 0) {
        const pcm = new Int16Array(data);
        if (pcm.length > this.queue.length - this.size) {
          this.port.postMessage({ type: 'overflow' });
          return;
        }
        const offset = (this.read + this.size) % this.queue.length;
        const first = Math.min(this.queue.length - offset, pcm.length);
        this.queue.set(pcm.subarray(0, first), offset);
        if (first < pcm.length) this.queue.set(pcm.subarray(first), 0);
        this.size += pcm.length;
      }
    };
  }
  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    if (!this.started && this.size && (this.size >= 960 || this.final)) {
      this.started = true;
      this.port.postMessage({ type: 'played' });
    }
    if (this.started) {
      const count = Math.min(out.length, this.size);
      const gain = this.duck ? 0.12 / 32768 : 1 / 32768;
      for (let i = 0; i < count; i++) {
        out[i] = this.queue[this.read] * gain;
        this.read = (this.read + 1) % this.queue.length;
      }
      this.size -= count;
      if (this.size === 0) {
        this.started = this.final = false;
        this.port.postMessage({ type: 'drained' });
      }
    }
    return true;
  }
}

registerProcessor('omp-mic', MicCapture);
registerProcessor('omp-speech', SpeechPlayback);
