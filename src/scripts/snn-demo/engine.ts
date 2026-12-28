// =========================================
// Bit-exact model of the Spiking CNN Accelerator
//
// The same integer arithmetic as the RTL (and as the golden model in
// model/export_rtl.py of the Spiking-CNN-Accelerator repo):
//
//   spike encoder : 16-bit Fibonacci LFSR (taps 16,14,13,11, seed 0xACE1),
//                   advanced once per pixel sent; spike = lfsr[15:8] < pixel
//   conv          : 3 channels, 5x5 kernel, Q8.8 weights, spikes just switch
//                   each weight on or off (no multipliers)
//   leaky neuron  : reset = v > 256; v' = (v >>> 1) + I - reset*256;
//                   spike = v' > 256   (beta = 0.5, threshold 1.0 in Q8.8)
//   linear        : 1728 conv spikes -> 10 output neurons, same leaky neuron
//   prediction    : output neuron with the most spikes (lowest index on a tie)
// =========================================

export const DIM = 28;
export const K = 5;
export const OUT = DIM - K + 1; // 24
export const NUM_WIN = OUT * OUT; // 576
export const CH = 3;
export const NOUT = 10;
export const THRESH = 256;
export const LFSR_SEED = 0xace1;
export const NUM_STEPS = 50;

export interface Model {
  convW: number[][]; // [3][25], index kh*5+kw
  convB: number[]; // [3]
  linW: number[][]; // [10][1728], index channel*576 + row*24 + col
  linB: number[]; // [10]
  samples: { index: number; label: number; pixels: number[] }[];
}

/** Everything that happened during one time step. */
export interface Step {
  lfsrStart: number; // LFSR state when the step's first pixel was sent
  inSpikes: Uint8Array; // 784
  v1: Int32Array; // 3*576 conv neuron voltages after this step
  spk1: Uint8Array; // 3*576 conv neuron spikes
  cur2: Int32Array; // 10 currents into the output neurons
  v2: Int32Array; // 10 output voltages after this step
  spk2: Uint8Array; // 10 output spikes
}

export interface Run {
  steps: Step[];
  counts: number[]; // spikes per output neuron over all steps
  prediction: number;
}

export function lfsrNext(s: number): number {
  const fb = ((s >> 15) ^ (s >> 13) ^ (s >> 12) ^ (s >> 10)) & 1;
  return ((s << 1) & 0xffff) | fb;
}

/** Leaky integrate-and-fire update, in place. Returns nothing; writes v and spk. */
function lif(v: Int32Array, current: Int32Array, spk: Uint8Array) {
  for (let i = 0; i < v.length; i++) {
    const reset = v[i] > THRESH ? THRESH : 0;
    const nv = (v[i] >> 1) + current[i] - reset;
    v[i] = nv;
    spk[i] = nv > THRESH ? 1 : 0;
  }
}

/** Run a full forward pass (numSteps time steps) on a 28x28 image of 0-255 pixels. */
export function runNetwork(model: Model, pixels: ArrayLike<number>, numSteps = NUM_STEPS, seed = LFSR_SEED): Run {
  const steps: Step[] = [];
  const v1 = new Int32Array(CH * NUM_WIN);
  const v2 = new Int32Array(NOUT);
  const counts = new Array(NOUT).fill(0);
  let s = seed;

  for (let t = 0; t < numSteps; t++) {
    // 1. Spike encoder: the image streams in once per time step
    const lfsrStart = s;
    const inSpikes = new Uint8Array(DIM * DIM);
    for (let k = 0; k < DIM * DIM; k++) {
      inSpikes[k] = s >> 8 < pixels[k] ? 1 : 0;
      s = lfsrNext(s);
    }

    // 2. Convolution: add a weight wherever the input spiked
    const cur1 = new Int32Array(CH * NUM_WIN);
    for (let c = 0; c < CH; c++) {
      const w = model.convW[c];
      const b = model.convB[c];
      for (let r = 0; r < OUT; r++) {
        for (let col = 0; col < OUT; col++) {
          let sum = b;
          for (let kh = 0; kh < K; kh++) {
            const row = (r + kh) * DIM + col;
            for (let kw = 0; kw < K; kw++) {
              if (inSpikes[row + kw]) sum += w[kh * K + kw];
            }
          }
          cur1[c * NUM_WIN + r * OUT + col] = sum;
        }
      }
    }
    const spk1 = new Uint8Array(CH * NUM_WIN);
    lif(v1, cur1, spk1);

    // 3. Fully connected layer: again, only spiking inputs add their weight
    const cur2 = new Int32Array(NOUT);
    for (let n = 0; n < NOUT; n++) {
      const w = model.linW[n];
      let sum = model.linB[n];
      for (let i = 0; i < spk1.length; i++) if (spk1[i]) sum += w[i];
      cur2[n] = sum;
    }
    const spk2 = new Uint8Array(NOUT);
    lif(v2, cur2, spk2);
    for (let n = 0; n < NOUT; n++) counts[n] += spk2[n];

    steps.push({ lfsrStart, inSpikes, v1: v1.slice(), spk1, cur2, v2: v2.slice(), spk2 });
  }

  return { steps, counts, prediction: argmaxFirst(counts) };
}

/** Index of the largest value; the lowest index wins a tie (like sys_top). */
export function argmaxFirst(values: number[]): number {
  let best = 0;
  for (let i = 1; i < values.length; i++) if (values[i] > values[best]) best = i;
  return best;
}

/** Spike counts up to and including time step t. */
export function countsUpTo(run: Run, t: number): number[] {
  const counts = new Array(NOUT).fill(0);
  for (let i = 0; i <= t && i < run.steps.length; i++) {
    for (let n = 0; n < NOUT; n++) counts[n] += run.steps[i].spk2[n];
  }
  return counts;
}
