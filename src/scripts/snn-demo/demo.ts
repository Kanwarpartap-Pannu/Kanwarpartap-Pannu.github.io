// =========================================
// UI for <SnnDemo />: input picker, drawing pad, playback and drawing of
// every pipeline stage. The maths lives in engine.ts.
// =========================================
import {
  CH,
  DIM,
  NOUT,
  NUM_STEPS,
  NUM_WIN,
  OUT,
  THRESH,
  countsUpTo,
  runNetwork,
  type Model,
  type Run,
} from "./engine";

type Phase = "idle" | "load" | "run" | "done";
type RGB = [number, number, number];

const NUM_PIX = DIM * DIM;
const LOAD_MS = 900; // how long the UART "transfer" animation takes at Normal speed

function hexToRgb(hex: string, fallback: RGB): RGB {
  const m = hex.trim().match(/^#?([0-9a-f]{6})$/i);
  if (!m) return fallback;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

/** Fill a small canvas, one colour per cell. */
function paint(canvas: HTMLCanvasElement, w: number, h: number, colour: (i: number) => RGB) {
  const ctx = canvas.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const c = colour(i);
    img.data[i * 4] = c[0];
    img.data[i * 4 + 1] = c[1];
    img.data[i * 4 + 2] = c[2];
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
}

export async function initSnnDemo(root: HTMLElement) {
  const $ = <T extends Element = HTMLElement>(ref: string) => root.querySelector<T>(`[data-ref="${ref}"]`)!;

  // ---- theme colours -------------------------------------------------------------------
  const css = getComputedStyle(document.documentElement);
  const accent = hexToRgb(css.getPropertyValue("--site-accent"), [49, 92, 128]);
  const ink = hexToRgb(css.getPropertyValue("--site-heading"), [41, 37, 36]);
  const bg = hexToRgb(css.getPropertyValue("--site-surface-alt"), [242, 237, 229]);
  const negative: RGB = [88, 150, 214]; // blue for negative weights / voltages, against the gold accent

  // ---- model -------------------------------------------------------------------------------
  let model: Model;
  try {
    model = await (await fetch(root.dataset.model!)).json();
  } catch {
    $("predText").textContent = "Couldn't load the network weights.";
    return;
  }

  // ---- state --------------------------------------------------------------------------------
  let pixels: number[] = model.samples[0].pixels;
  let label: number | null = model.samples[0].label;
  let run: Run = runNetwork(model, pixels);
  let phase: Phase = "done";
  let t = NUM_STEPS; // number of time steps completed (0..50)
  let loaded = NUM_PIX; // bytes received (for the UART animation)
  let view: "spikes" | "voltage" = "spikes";
  let playing = false;
  let raf = 0;
  let last = 0;
  let acc = 0;

  const speed = () => Number($<HTMLSelectElement>("speed").value);

  // ---- sample picker ---------------------------------------------------------------------
  const sampleButtons: HTMLButtonElement[] = [];
  const tileClass =
    "relative h-12 w-12 overflow-hidden rounded-lg border-2 transition sm:h-14 sm:w-14";

  model.samples.forEach((sample, i) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = tileClass;
    btn.title = `MNIST test image ${sample.index} (a ${sample.label})`;
    btn.setAttribute("aria-label", btn.title);
    const c = document.createElement("canvas");
    c.width = c.height = DIM;
    c.className = "pix h-full w-full";
    c.style.imageRendering = "pixelated";
    paint(c, DIM, DIM, (k) => mix(bg, ink, sample.pixels[k] / 255));
    btn.appendChild(c);
    btn.addEventListener("click", () => selectSample(i));
    $("samples").appendChild(btn);
    sampleButtons.push(btn);
  });

  const drawBtn = document.createElement("button");
  drawBtn.type = "button";
  drawBtn.className = `${tileClass} flex flex-col items-center justify-center bg-surface text-[11px] font-semibold text-heading`;
  drawBtn.innerHTML = `<span class="text-lg leading-none">✎</span><span>Draw</span>`;
  drawBtn.addEventListener("click", () => selectDraw());
  $("samples").appendChild(drawBtn);
  sampleButtons.push(drawBtn);

  function highlight(index: number) {
    sampleButtons.forEach((b, i) => {
      b.style.borderColor = i === index ? `rgb(${accent})` : "var(--site-border)";
    });
  }

  function setInput(newPixels: number[], newLabel: number | null, animate: boolean) {
    pixels = newPixels;
    label = newLabel;
    run = runNetwork(model, pixels);
    if (animate) {
      restart();
    } else {
      stop();
      phase = "done";
      t = NUM_STEPS;
      loaded = NUM_PIX;
      render();
    }
  }

  function selectSample(i: number) {
    highlight(i);
    $("drawPanel").hidden = true;
    setInput(model.samples[i].pixels, model.samples[i].label, true);
  }

  function selectDraw() {
    highlight(sampleButtons.length - 1);
    $("drawPanel").hidden = false;
    clearPad();
  }

  // ---- drawing pad ---------------------------------------------------------------------------
  const pad = $<HTMLCanvasElement>("pad");
  const pctx = pad.getContext("2d")!;
  let drawing = false;
  let hasInk = false;

  function clearPad() {
    pctx.clearRect(0, 0, pad.width, pad.height);
    hasInk = false;
    stop();
    pixels = new Array(NUM_PIX).fill(0);
    label = null;
    run = runNetwork(model, pixels);
    phase = "idle";
    t = 0;
    loaded = 0;
    render();
  }

  function padPoint(e: PointerEvent): [number, number] {
    const r = pad.getBoundingClientRect();
    return [((e.clientX - r.left) / r.width) * pad.width, ((e.clientY - r.top) / r.height) * pad.height];
  }

  pad.addEventListener("pointerdown", (e) => {
    drawing = true;
    hasInk = true;
    pad.setPointerCapture(e.pointerId);
    const [x, y] = padPoint(e);
    pctx.lineCap = "round";
    pctx.lineJoin = "round";
    pctx.lineWidth = 22;
    pctx.strokeStyle = "#1c1917"; // the pad is always white, so not a theme colour
    pctx.beginPath();
    pctx.moveTo(x, y);
    pctx.lineTo(x + 0.1, y);
    pctx.stroke();
  });
  pad.addEventListener("pointermove", (e) => {
    if (!drawing) return;
    const [x, y] = padPoint(e);
    pctx.lineTo(x, y);
    pctx.stroke();
  });
  const endStroke = () => {
    if (!drawing) return;
    drawing = false;
    if (hasInk) setInput(padToMnist(), null, false);
  };
  pad.addEventListener("pointerup", endStroke);
  pad.addEventListener("pointercancel", endStroke);
  $("clear").addEventListener("click", clearPad);

  /** Scale the drawing into a 20x20 box and centre it by mass in 28x28, like MNIST. */
  function padToMnist(): number[] {
    const { width: W, height: H } = pad;
    const alpha = pctx.getImageData(0, 0, W, H).data;
    let minX = W, minY = H, maxX = -1, maxY = -1;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (alpha[(y * W + x) * 4 + 3] > 20) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return new Array(NUM_PIX).fill(0);

    const bw = maxX - minX + 1;
    const bh = maxY - minY + 1;
    const scale = 20 / Math.max(bw, bh);
    const dw = Math.max(1, Math.round(bw * scale));
    const dh = Math.max(1, Math.round(bh * scale));

    // Two-step downscale for a smoother result
    const mid = document.createElement("canvas");
    mid.width = dw * 4;
    mid.height = dh * 4;
    const mctx = mid.getContext("2d")!;
    mctx.imageSmoothingQuality = "high";
    mctx.drawImage(pad, minX, minY, bw, bh, 0, 0, mid.width, mid.height);
    const small = document.createElement("canvas");
    small.width = dw;
    small.height = dh;
    const sctx = small.getContext("2d")!;
    sctx.imageSmoothingQuality = "high";
    sctx.drawImage(mid, 0, 0, dw, dh);
    const s = sctx.getImageData(0, 0, dw, dh).data;

    // Centre of mass of the scaled digit
    let mass = 0, cx = 0, cy = 0;
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const a = s[(y * dw + x) * 4 + 3];
        mass += a;
        cx += a * x;
        cy += a * y;
      }
    }
    cx /= mass || 1;
    cy /= mass || 1;
    const ox = Math.round(DIM / 2 - cx - 0.5);
    const oy = Math.round(DIM / 2 - cy - 0.5);

    const out = new Array(NUM_PIX).fill(0);
    for (let y = 0; y < dh; y++) {
      for (let x = 0; x < dw; x++) {
        const tx = x + ox, ty = y + oy;
        if (tx >= 0 && tx < DIM && ty >= 0 && ty < DIM) {
          out[ty * DIM + tx] = Math.min(255, Math.round(s[(y * dw + x) * 4 + 3] * 1.15));
        }
      }
    }
    return out;
  }

  // ---- playback -----------------------------------------------------------------------------
  function stop() {
    playing = false;
    cancelAnimationFrame(raf);
    updatePlayButton();
  }

  function start() {
    if (phase === "done") {
      phase = "idle";
      t = 0;
      loaded = 0;
    }
    playing = true;
    last = performance.now();
    acc = 0;
    raf = requestAnimationFrame(tick);
    updatePlayButton();
  }

  function restart() {
    stop();
    phase = "idle";
    t = 0;
    loaded = 0;
    start();
  }

  function tick(now: number) {
    const dt = Math.min(100, now - last);
    last = now;
    const stepMs = speed();

    if (phase === "idle") phase = "load";
    if (phase === "load") {
      loaded = Math.min(NUM_PIX, loaded + (dt / ((LOAD_MS * stepMs) / 140)) * NUM_PIX);
      if (loaded >= NUM_PIX) {
        phase = "run";
        acc = 0;
      }
    } else if (phase === "run") {
      acc += dt;
      while (acc >= stepMs && t < NUM_STEPS) {
        acc -= stepMs;
        t++;
      }
      if (t >= NUM_STEPS) phase = "done";
    }

    render();
    if (phase === "done") stop();
    else if (playing) raf = requestAnimationFrame(tick);
  }

  function stepOnce() {
    stop();
    if (phase === "idle" || phase === "load") {
      loaded = NUM_PIX;
      phase = "run";
    }
    if (phase === "done") return;
    t = Math.min(NUM_STEPS, t + 1);
    if (t === NUM_STEPS) phase = "done";
    render();
  }

  function updatePlayButton() {
    const btn = $("play");
    btn.textContent = playing ? "❚❚ Pause" : phase === "done" ? "↻ Replay" : phase === "idle" ? "▶ Run" : "▶ Resume";
  }

  $("play").addEventListener("click", () => (playing ? stop() : start()));
  $("step").addEventListener("click", stepOnce);
  $("reset").addEventListener("click", () => {
    stop();
    phase = "idle";
    t = 0;
    loaded = 0;
    render();
  });
  $<HTMLInputElement>("scrub").addEventListener("input", (e) => {
    stop();
    t = Number((e.target as HTMLInputElement).value);
    loaded = NUM_PIX;
    phase = t >= NUM_STEPS ? "done" : "run";
    render();
  });

  root.querySelectorAll<HTMLButtonElement>("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      view = btn.dataset.view as typeof view;
      render();
    });
  });

  // ---- static pieces: kernels, raster labels, LEDs -----------------------------------------
  for (let c = 0; c < CH; c++) {
    const w = model.convW[c];
    const max = Math.max(...w.map(Math.abs)) || 1;
    paint($<HTMLCanvasElement>(`kernel${c}`), 5, 5, (i) =>
      w[i] >= 0 ? mix(bg, accent, w[i] / max) : mix(bg, negative, -w[i] / max),
    );
  }

  const rowHeight = 100 / NOUT;
  for (let n = 0; n < NOUT; n++) {
    for (const [ref, text] of [["rasterLabels", String(n)], ["rasterCounts", "0"]] as const) {
      const d = document.createElement("div");
      d.className = `flex items-center font-mono text-[11px] text-muted ${ref === "rasterCounts" ? "justify-end" : ""}`;
      d.style.height = `${rowHeight}%`;
      d.textContent = text;
      $(ref).appendChild(d);
    }
  }
  // The label/count columns stretch to the raster's height
  const syncRasterRows = () => {
    const h = $("raster").getBoundingClientRect().height;
    for (const ref of ["rasterLabels", "rasterCounts"]) {
      $(ref).style.height = `${h}px`;
    }
  };
  new ResizeObserver(syncRasterRows).observe($("raster"));

  const ledPred: HTMLSpanElement[] = [];
  for (let b = 3; b >= 0; b--) {
    const led = document.createElement("span");
    led.className = "led";
    led.title = `led_pred[${b}]`;
    $("ledPred").appendChild(led);
    ledPred.unshift(led); // ledPred[b] = bit b
  }

  // ---- render ---------------------------------------------------------------------------------
  const fmt = new Intl.NumberFormat("en-US");

  function render() {
    const step = t > 0 ? run.steps[t - 1] : null;

    // Controls
    $("tLabel").textContent = `t = ${t} / ${NUM_STEPS}`;
    $<HTMLInputElement>("scrub").value = String(t);
    updatePlayButton();
    root.querySelectorAll<HTMLElement>("[data-state]").forEach((chip) => {
      chip.classList.toggle("active", chip.dataset.state === phase);
    });
    root.querySelectorAll<HTMLElement>("[data-view]").forEach((b) => {
      b.classList.toggle("active", b.dataset.view === view);
    });

    // 01 UART receive
    const received = Math.floor(loaded);
    paint($<HTMLCanvasElement>("image"), DIM, DIM, (i) => (i < received ? mix(bg, ink, pixels[i] / 255) : bg));
    $("loadBar").style.width = `${(received / NUM_PIX) * 100}%`;
    $("loadText").textContent = `${fmt.format(received)} / 784 bytes`;

    // 02 Spike encoder (the digit is shown faintly underneath)
    paint($<HTMLCanvasElement>("inSpikes"), DIM, DIM, (i) =>
      step?.inSpikes[i] ? accent : mix(bg, ink, (pixels[i] / 255) * 0.12),
    );
    const inCount = step ? step.inSpikes.reduce((a, b) => a + b, 0) : 0;
    $("inStat").textContent = step ? `${fmt.format(inCount)} spikes this step` : "no spikes yet";
    $("lfsr").textContent = `LFSR 0x${(step?.lfsrStart ?? 0xace1).toString(16).toUpperCase().padStart(4, "0")}`;

    // 03 Conv + leaky neurons
    let fired = 0;
    for (let c = 0; c < CH; c++) {
      paint($<HTMLCanvasElement>(`conv${c}`), OUT, OUT, (i) => {
        if (!step) return bg;
        const k = c * NUM_WIN + i;
        if (view === "spikes") return step.spk1[k] ? accent : bg;
        const v = step.v1[k];
        return v >= 0 ? mix(bg, accent, Math.min(1, v / (2 * THRESH))) : mix(bg, negative, Math.min(1, -v / (2 * THRESH)));
      });
    }
    if (step) for (let k = 0; k < step.spk1.length; k++) fired += step.spk1[k];
    $("convStat").textContent = `${fmt.format(fired)} / 1,728 fired`;
    $("convLegend").innerHTML =
      view === "spikes"
        ? `<span><span class="mr-1 inline-block h-2.5 w-2.5 rounded-sm align-middle" style="background:rgb(${accent})"></span>neuron spiked this step</span>`
        : `<span><span class="mr-1 inline-block h-2.5 w-2.5 rounded-sm align-middle" style="background:rgb(${negative})"></span>negative</span>` +
          `<span><span class="mr-1 inline-block h-2.5 w-2.5 rounded-sm align-middle" style="background:rgb(${accent})"></span>positive voltage (threshold 1.0)</span>`;

    // 04 Output raster
    drawRaster();
    const counts = countsUpTo(run, t - 1);
    const leader = t > 0 ? argmax(counts) : -1;
    $("rasterCounts").querySelectorAll("div").forEach((d, n) => {
      d.textContent = String(counts[n]);
      d.style.color = n === leader && counts[n] > 0 ? `rgb(${accent})` : "";
      d.style.fontWeight = n === leader && counts[n] > 0 ? "700" : "";
    });
    $("rasterLabels").querySelectorAll("div").forEach((d, n) => {
      d.style.color = n === leader && counts[n] > 0 ? `rgb(${accent})` : "";
      d.style.fontWeight = n === leader && counts[n] > 0 ? "700" : "";
    });
    $("fcStat").textContent = step
      ? `This step: ${fmt.format(fired)} spiking inputs × 10 neurons = ${fmt.format(fired * 10)} additions`
      : " ";

    // 05 Prediction, LEDs, reply
    const done = phase === "done";
    const anySpikes = counts.some((c) => c > 0);
    const pred = done ? run.prediction : leader;
    $("pred").textContent = t > 0 && (anySpikes || done) ? String(pred) : "–";
    $("pred").style.color = done ? `rgb(${accent})` : "";
    $("predText").textContent = done
      ? tieNote(run.counts)
      : phase === "run"
        ? anySpikes
          ? `Leading after ${t} step${t === 1 ? "" : "s"}`
          : "No output spikes yet"
        : phase === "load"
          ? "Receiving the image…"
          : "Waiting for an image";
    $("labelText").textContent =
      done && label !== null
        ? run.prediction === label
          ? `True label ${label}: correct ✓`
          : `True label ${label}: wrong ✗ (the hardware gets this one wrong too)`
        : done && label === null
          ? "Your drawing"
          : " ";

    ledPred.forEach((led, b) => led.classList.toggle("on", done && ((run.prediction >> b) & 1) === 1));
    const busy = $("ledBusy");
    busy.classList.add("green");
    busy.classList.toggle("on", phase === "run");

    $("reply").textContent = done
      ? [run.prediction, ...run.counts].map((v) => v.toString(16).toUpperCase().padStart(2, "0")).join(" ")
      : "waiting…";
    $("reply").title = done ? "byte 0 = prediction, bytes 1–10 = spike counts of neurons 0–9" : "";
  }

  function argmax(values: number[]) {
    let best = 0;
    for (let i = 1; i < values.length; i++) if (values[i] > values[best]) best = i;
    return best;
  }

  function tieNote(counts: number[]) {
    const top = Math.max(...counts);
    if (top === 0) return "No output neuron fired, so it defaults to 0";
    const tied = counts.filter((c) => c === top).length;
    return tied > 1
      ? `Tie at ${top} spikes: the lowest digit wins, as in sys_top`
      : `Neuron ${run.prediction} fired the most: ${top} of 50 steps`;
  }

  function drawRaster() {
    const canvas = $<HTMLCanvasElement>("raster");
    const ctx = canvas.getContext("2d")!;
    const W = canvas.width;
    const H = canvas.height;
    const cw = W / NUM_STEPS;
    const ch = H / NOUT;
    ctx.fillStyle = `rgb(${bg})`;
    ctx.fillRect(0, 0, W, H);
    for (let s = 0; s < t; s++) {
      const st = run.steps[s];
      for (let n = 0; n < NOUT; n++) {
        let colour: RGB | null = null;
        if (st.spk2[n]) colour = accent;
        else if (st.v2[n] > 0) colour = mix(bg, accent, Math.min(1, st.v2[n] / THRESH) * 0.35);
        if (colour) {
          ctx.fillStyle = `rgb(${colour})`;
          ctx.fillRect(s * cw + 1, n * ch + 2, cw - 2, ch - 4);
        }
      }
    }
    if (phase === "run" && t > 0 && t <= NUM_STEPS) {
      ctx.strokeStyle = `rgba(${ink}, 0.5)`;
      ctx.lineWidth = 1;
      ctx.strokeRect((t - 1) * cw + 0.5, 0.5, cw - 1, H - 1);
    }
  }

  // ---- go -----------------------------------------------------------------------------------
  highlight(0);
  render();
  syncRasterRows();

  // Play once the first time the demo scrolls into view (unless reduced motion is on)
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!reduced) {
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          if (phase === "done" && label === model.samples[0].label && pixels === model.samples[0].pixels) restart();
        }
      },
      { threshold: 0.35 },
    );
    io.observe(root);
  }
}
