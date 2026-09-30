/*
 * offscreen.js — runs the local PII NER model.
 *
 * Lives in an offscreen document rather than the content script (one model
 * instance for all tabs, not one per tab) or the service worker (which cannot
 * hold WASM reliably and gets killed mid-task).
 *
 * Model: onnx-community/bert-small-pii-detection (prajjwal1/bert-small, 4L/512h,
 * int8 ~29MB). Fetched by scripts/fetch-model.mjs — nothing is loaded remotely.
 */
// NOT transformers.web.min.js: that build has bare imports ("onnxruntime-web/webgpu",
// "onnxruntime-common") which a browser cannot resolve without an import map, so the
// module failed to link, offscreen.js never evaluated, and this document registered no
// message listener at all — every NER request timed out with "offscreen did not
// respond". transformers.min.js inlines the runtime and needs no map.
import {
  env, pipeline, AutoProcessor, AutoTokenizer, MoonshineForConditionalGeneration,
} from '../vendor/transformers.min.js';

env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = chrome.runtime.getURL('models/');
env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('vendor/');
// Extension pages are not cross-origin isolated, so there is no SharedArrayBuffer
// and therefore no threading. Asking for more threads fails at init.
env.backends.onnx.wasm.numThreads = 1;

const MODEL_ID = 'bert-small-pii-detection';
const BATCH = 16;

let nerPromise = null;
let loadMs = 0;

function getNer() {
  if (!nerPromise) {
    const t0 = performance.now();
    nerPromise = pipeline('token-classification', MODEL_ID, { dtype: 'q8' })
      .then((p) => {
        loadMs = Math.round(performance.now() - t0);
        return p;
      })
      .catch((e) => {
        nerPromise = null; // let the next attempt retry rather than cache the failure
        throw e;
      });
  }
  return nerPromise;
}

async function run(texts) {
  const ner = await getNer();
  const out = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const chunk = texts.slice(i, i + BATCH);
    // 'first' is not a valid strategy in this build — only 'none' and 'simple'. It
    // threw on every call. 'simple' groups the B-/I- tokens into whole entities.
    const raw = await ner(chunk, { aggregation_strategy: 'simple' });
    // Array input yields array-of-arrays; normalise in case a single-item chunk
    // comes back flat.
    const per = Array.isArray(raw[0]) || raw.length === 0 ? raw : [raw];
    for (let j = 0; j < chunk.length; j++) {
      out.push((per[j] || []).map((e) => ({
        entity_group: e.entity_group ?? e.entity,
        score: e.score,
        start: e.start,
        end: e.end,
        word: e.word,
      })));
    }
  }
  return out;
}

/*
 * Voice fallback (HANDOFF §21): Moonshine-tiny speech-to-text, for browsers where
 * Chrome's own on-device recognizer never installs (Brave). Same runtime as NER.
 *
 * Loaded as its three parts, not via pipeline(): this transformers.js build's ASR
 * pipeline never loads Moonshine's processor or tokenizer and fails with
 * "reading 'feature_extractor'". graphOptimizationLevel 'basic' because the default
 * ('all') trips over the q8 decoder's quantized embedding ("Missing required scale:
 * ...embed_tokens.weight_merged_0_scale") and the session never gets created.
 *
 * Measured in a browser tab with these exact settings (single thread, q8): load 3.2s
 * once, a 3s command ~270ms warm / ~390ms cold, an 11s sentence ~1.0s.
 */
const ASR_ID = 'moonshine-tiny';
const ASR_RATE = 16000;
const TOKENS_PER_SECOND = 6.5; // Moonshine's own cap: stops runaway repeats on silence

let asrPromise = null;
let asrLoadMs = 0;

function getAsr() {
  if (!asrPromise) {
    const t0 = performance.now();
    asrPromise = Promise.all([
      AutoProcessor.from_pretrained(ASR_ID),
      AutoTokenizer.from_pretrained(ASR_ID),
      MoonshineForConditionalGeneration.from_pretrained(ASR_ID, {
        dtype: 'q8',
        session_options: { graphOptimizationLevel: 'basic' },
      }),
    ]).then(([processor, tokenizer, model]) => {
      asrLoadMs = Math.round(performance.now() - t0);
      return { processor, tokenizer, model };
    }).catch((e) => {
      asrPromise = null; // retry next time rather than caching the failure
      throw e;
    });
  }
  return asrPromise;
}

// 16-bit PCM arrives base64-encoded (a Float32Array would not survive the message
// channel's JSON cloning); back to [-1, 1] floats here.
function decodePcm(b64) {
  const bin = atob(b64);
  const pcm = new Int16Array(bin.length / 2);
  for (let i = 0; i < pcm.length; i++) {
    pcm[i] = (bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8)) << 16 >> 16;
  }
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i] / 32768;
  return out;
}

async function transcribe(b64) {
  const { processor, tokenizer, model } = await getAsr();
  const audio = decodePcm(b64);
  const t0 = performance.now();
  const inputs = await processor(audio);
  const ids = await model.generate({
    ...inputs,
    max_new_tokens: Math.ceil((audio.length / ASR_RATE) * TOKENS_PER_SECOND) + 5,
  });
  const text = tokenizer.batch_decode(ids, { skip_special_tokens: true })[0].trim();
  return { text, ms: Math.round(performance.now() - t0), loadMs: asrLoadMs };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return false;
  const jobs = {
    NER: async () => ({ entities: await run(msg.texts || []), loadMs }),
    ASR: () => transcribe(msg.pcm || ''),
    ASR_WARM: async () => { await getAsr(); return { loadMs: asrLoadMs }; },
  };
  if (!jobs[msg.type]) return false;
  (async () => {
    try {
      sendResponse({ ok: true, ...(await jobs[msg.type]()) });
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
  })();
  return true;
});
