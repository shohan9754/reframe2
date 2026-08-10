import { FFmpeg } from "https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/esm/index.js";
import { fetchFile } from "https://unpkg.com/@ffmpeg/util@0.12.2/dist/esm/index.js";

/* ---------------------------------------------------------
   Reframe — Hybrid Method
   Strips phone-camera container metadata (major_brand,
   com.android.version, creation_time) and rewrites the
   container as a generic "isom" file, exactly like an
   editing-tool export. Video/audio streams are copied
   byte-for-byte (-c copy) — no re-encode, no quality loss.
   Everything runs in the browser via FFmpeg.wasm.
--------------------------------------------------------- */

const CORE_BASE = "https://unpkg.com/@ffmpeg/core@0.12.10/dist/esm";
const WORKER_URL = "https://unpkg.com/@ffmpeg/ffmpeg@0.12.15/dist/esm/worker.js";

const els = {
  engineDot: document.getElementById("engineDot"),
  engineStatus: document.getElementById("engineStatus"),

  stepIndicator: document.getElementById("stepIndicator"),

  dropzone: document.getElementById("dropzone"),
  fileInput: document.getElementById("fileInput"),

  stageUpload: document.getElementById("stageUpload"),
  stageMethod: document.getElementById("stageMethod"),
  stageRender: document.getElementById("stageRender"),
  stageDone: document.getElementById("stageDone"),
  stageError: document.getElementById("stageError"),

  changeVideoBtn: document.getElementById("changeVideoBtn"),
  previewVideo: document.getElementById("previewVideo"),
  srcName: document.getElementById("srcName"),
  srcMeta: document.getElementById("srcMeta"),

  startBtn: document.getElementById("startBtn"),
  renderFileName: document.getElementById("renderFileName"),
  progressFill: document.getElementById("progressFill"),
  progressPct: document.getElementById("progressPct"),

  doneName: document.getElementById("doneName"),
  doneMeta: document.getElementById("doneMeta"),
  downloadBtn: document.getElementById("downloadBtn"),
  restartBtn: document.getElementById("restartBtn"),

  errMsg: document.getElementById("errMsg"),
  retryBtn: document.getElementById("retryBtn"),
};

let ffmpeg = null;
let engineReady = false;
let currentFile = null;
let outputBlobUrl = null;

/* ---------------- Stage / step-indicator control ---------------- */
function showStage(name) {
  const stages = {
    upload: els.stageUpload,
    method: els.stageMethod,
    render: els.stageRender,
    done: els.stageDone,
    error: els.stageError,
  };
  Object.values(stages).forEach((s) => s.classList.add("hidden"));
  stages[name].classList.remove("hidden");

  const stepForStage = { upload: "video", method: "method", render: "method", done: "download", error: "method" };
  setActiveStep(stepForStage[name]);
}

function setActiveStep(stepKey) {
  const order = ["video", "method", "download"];
  const activeIdx = order.indexOf(stepKey);
  [...els.stepIndicator.querySelectorAll(".step-node")].forEach((node) => {
    const idx = order.indexOf(node.dataset.step);
    node.classList.remove("active", "done");
    if (idx < activeIdx) node.classList.add("done");
    else if (idx === activeIdx) node.classList.add("active");
  });
}

function setEngineStatus(state, label) {
  els.engineDot.className = "status-dot " + state;
  els.engineStatus.textContent = label;
}

function formatBytes(bytes) {
  if (!bytes) return "—";
  const mb = bytes / (1024 * 1024);
  if (mb < 1) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${mb.toFixed(1)} MB`;
}

function formatDuration(sec) {
  if (!sec || !isFinite(sec)) return "";
  const s = Math.round(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}:${String(r).padStart(2, "0")}` : `0:${String(r).padStart(2, "0")}`;
}

function setProgress(pct) {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  els.progressFill.style.width = clamped + "%";
  els.progressPct.textContent = clamped + "%";
}

/* ---------------- Engine load (lazy, parallel download w/ progress) ---------------- */
let engineLoadPromise = null;

async function fetchAsBlobURLWithProgress(url, mimeType, onBytes) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: ${res.status}`);
  const total = Number(res.headers.get("content-length")) || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onBytes(received, total);
  }
  const blob = new Blob(chunks, { type: mimeType });
  return URL.createObjectURL(blob);
}

function setEngineLoadProgress(pct, receivedMB) {
  const label = pct !== null ? `${pct}%` : `${receivedMB} MB`;
  setEngineStatus("busy", `ইঞ্জিন ডাউনলোড হচ্ছে… ${label}`);
  if (!els.stageRender.classList.contains("hidden")) {
    setProgress(pct !== null ? pct : 0);
  }
}

async function loadEngine() {
  if (engineReady) return;
  if (engineLoadPromise) return engineLoadPromise;

  engineLoadPromise = (async () => {
    setEngineStatus("busy", "ইঞ্জিন ডাউনলোড হচ্ছে… 0%");
    ffmpeg = new FFmpeg();

    const totals = { worker: 0, core: 0, wasm: 0 };
    const received = { worker: 0, core: 0, wasm: 0 };
    function reportCombined(key, r, t) {
      received[key] = r;
      if (t) totals[key] = t;
      const sumTotal = totals.worker + totals.core + totals.wasm;
      const sumReceived = received.worker + received.core + received.wasm;
      if (sumTotal > 0) {
        setEngineLoadProgress(Math.min(100, Math.round((sumReceived / sumTotal) * 100)), null);
      } else {
        setEngineLoadProgress(null, (sumReceived / (1024 * 1024)).toFixed(1));
      }
    }

    try {
      const withTimeout = (promise, ms, label) =>
        Promise.race([
          promise,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error(`Timed out loading ${label} after ${ms / 1000}s`)), ms)
          ),
        ]);

      const [classWorkerURL, coreURL, wasmURL] = await Promise.all([
        withTimeout(
          fetchAsBlobURLWithProgress(WORKER_URL, "text/javascript", (r, t) => reportCombined("worker", r, t)),
          90000,
          "worker.js"
        ),
        withTimeout(
          fetchAsBlobURLWithProgress(`${CORE_BASE}/ffmpeg-core.js`, "text/javascript", (r, t) => reportCombined("core", r, t)),
          90000,
          "ffmpeg-core.js"
        ),
        withTimeout(
          fetchAsBlobURLWithProgress(`${CORE_BASE}/ffmpeg-core.wasm`, "application/wasm", (r, t) => reportCombined("wasm", r, t)),
          120000,
          "ffmpeg-core.wasm"
        ),
      ]);

      await ffmpeg.load({ classWorkerURL, coreURL, wasmURL });
      engineReady = true;
      setEngineStatus("ready", "ইঞ্জিন প্রস্তুত");
    } catch (err) {
      console.error(err);
      setEngineStatus("error", "ইঞ্জিন লোড ব্যর্থ");
      ffmpeg = null;
      engineReady = false;
      throw err;
    } finally {
      engineLoadPromise = null;
    }
  })();

  return engineLoadPromise;
}

loadEngine().catch(() => {});

/* ---------------- File selection ---------------- */
els.dropzone.addEventListener("click", () => els.fileInput.click());
els.dropzone.addEventListener("keydown", (e) => {
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    els.fileInput.click();
  }
});
["dragover", "dragenter"].forEach((evt) =>
  els.dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropzone.classList.add("drag-over");
  })
);
["dragleave", "drop"].forEach((evt) =>
  els.dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropzone.classList.remove("drag-over");
  })
);
els.dropzone.addEventListener("drop", (e) => {
  const file = e.dataTransfer.files[0];
  if (file) handleFile(file);
});
els.fileInput.addEventListener("change", (e) => {
  const file = e.target.files[0];
  if (file) handleFile(file);
});

function handleFile(file) {
  if (!file.type.startsWith("video/")) {
    alert("দয়া করে একটি ভিডিও ফাইল নির্বাচন করুন।");
    return;
  }
  currentFile = file;
  const url = URL.createObjectURL(file);
  els.previewVideo.src = url;

  els.previewVideo.onloadedmetadata = () => {
    els.srcName.textContent = file.name;
    els.srcMeta.textContent = `${formatBytes(file.size)} · ${els.previewVideo.videoWidth}×${els.previewVideo.videoHeight} · ${formatDuration(els.previewVideo.duration)}`;
    els.renderFileName.textContent = file.name;
    showStage("method");
  };
}

/* ---------------- Navigation ---------------- */
els.changeVideoBtn.addEventListener("click", resetToUpload);
els.restartBtn.addEventListener("click", resetToUpload);
els.retryBtn.addEventListener("click", () => showStage("method"));

function resetToUpload() {
  currentFile = null;
  els.fileInput.value = "";
  if (outputBlobUrl) {
    URL.revokeObjectURL(outputBlobUrl);
    outputBlobUrl = null;
  }
  showStage("upload");
  if (!engineReady) loadEngine().catch(() => {});
}

/* ---------------- Render pipeline (Hybrid Method: metadata-strip remux) ---------------- */
els.startBtn.addEventListener("click", runRender);

async function runRender() {
  if (!currentFile) return;

  showStage("render");
  setProgress(0);

  try {
    await loadEngine();

    const inputName = "input" + guessExtension(currentFile.name);
    const outputName = "output.mp4";

    setProgress(20);
    await ffmpeg.writeFile(inputName, await fetchFile(currentFile));

    setProgress(50);
    // The core technique: pure stream copy (no re-encode) + strip all
    // metadata (creation_time, com.android.version, etc.) + rewrite the
    // container brand to a generic "isom" signature, same as a desktop
    // editing tool's export — instead of a raw phone-camera recording.
    await ffmpeg.exec([
      "-i", inputName,
      "-map_metadata", "-1",
      "-c", "copy",
      "-movflags", "+faststart",
      "-brand", "isom",
      outputName,
    ]);

    setProgress(90);
    const data = await ffmpeg.readFile(outputName);
    const blob = new Blob([data.buffer], { type: "video/mp4" });
    outputBlobUrl = URL.createObjectURL(blob);
    setProgress(100);

    const outName = currentFile.name.replace(/\.[^.]+$/, "") + "_reframe.mp4";
    els.doneName.textContent = outName;
    els.doneMeta.textContent = `${formatBytes(blob.size)} · MP4`;
    els.downloadBtn.href = outputBlobUrl;
    els.downloadBtn.setAttribute("download", outName);

    await ffmpeg.deleteFile(inputName);
    await ffmpeg.deleteFile(outputName);

    // brief pause so the 100% state is visible before switching stages
    setTimeout(() => showStage("done"), 250);
  } catch (err) {
    console.error(err);
    if (ffmpeg) {
      try { ffmpeg.terminate(); } catch (_) {}
    }
    ffmpeg = null;
    engineReady = false;

    const detail = err && (err.message || err.toString());
    els.errMsg.innerHTML =
      "ভিডিওটি প্রসেস করা যায়নি। ফাইলটি corrupt হতে পারে, অথবা এই ব্রাউজার সাপোর্ট করছে না। অন্য ভিডিও বা ব্রাউজার (Chrome) দিয়ে চেষ্টা করুন." +
      (detail ? `<br><span class="err-detail">${escapeHtml(detail)}</span>` : "");
    showStage("error");
  }
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function guessExtension(filename) {
  const dot = filename.lastIndexOf(".");
  return dot >= 0 ? filename.slice(dot) : ".mp4";
  }
