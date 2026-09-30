/*
 * Downloads everything the offscreen NER needs into extension/vendor and
 * extension/models. Run once after cloning:  node scripts/fetch-model.mjs
 *
 * MV3 forbids remote code, so Transformers.js and the ONNX runtime wasm must be
 * vendored locally rather than pulled from a CDN at runtime. Model weights are
 * data, not code, but we bundle those too so the agent works with no network.
 */
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PKG = '@huggingface/transformers';
const MODEL_REPO = 'onnx-community/bert-small-pii-detection-ONNX';
const MODEL_DIR = 'bert-small-pii-detection'; // the id offscreen.js asks for

const MODEL_FILES = [
  'config.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'special_tokens_map.json',
  'vocab.txt',
  'onnx/model_quantized.onnx',
];

// The names the transformers bundle actually looks for at runtime. Verified by
// grepping transformers.web.min.js for '*.wasm'; re-check if you bump the version.
const ORT_WASM = [
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.asyncify.wasm',
];

const json = async (url) => (await fetch(url)).json();

async function save(url, dest) {
  try {
    const s = await stat(dest);
    if (s.size > 0) return console.log(`  skip  ${dest.slice(ROOT.length)} (${(s.size / 1e6).toFixed(1)}MB)`);
  } catch { /* not downloaded yet */ }
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, buf);
  console.log(`  got   ${dest.slice(ROOT.length)} (${(buf.length / 1e6).toFixed(1)}MB)`);
}

const vendor = (f) => join(ROOT, 'extension', 'vendor', f);

console.log('vendor:');
const { version } = await json(`https://data.jsdelivr.com/v1/packages/npm/${PKG}/resolved`);
console.log(`  transformers.js ${version}`);
// The self-contained bundle. The `.web` build leaves onnxruntime as a bare import
// that only a bundler or an import map can resolve — in an extension page it just
// fails to link (offscreen.js then never runs at all).
await save(`https://cdn.jsdelivr.net/npm/${PKG}@${version}/dist/transformers.min.js`,
           vendor('transformers.min.js'));

// Pin the runtime to whatever this transformers release depends on - a mismatched
// wasm against its JS loader fails at model load with an unhelpful error.
const pkgJson = await json(`https://cdn.jsdelivr.net/npm/${PKG}@${version}/package.json`);
const ortVersion = pkgJson.dependencies['onnxruntime-web'];
console.log(`  onnxruntime-web ${ortVersion}`);
for (const f of ORT_WASM) {
  await save(`https://cdn.jsdelivr.net/npm/onnxruntime-web@${ortVersion}/dist/${f}`, vendor(f));
}

console.log(`model: ${MODEL_REPO}`);
for (const f of MODEL_FILES) {
  await save(`https://huggingface.co/${MODEL_REPO}/resolve/main/${f}`,
             join(ROOT, 'extension', 'models', MODEL_DIR, f));
}

// Face detection: pico.js (5.5KB pure JS, no wasm) + its frontal-face cascade.
// pico.js is code -> vendored per MV3; the cascade is data. Neither has been
// versioned upstream in years; pin to a commit if that ever changes.
console.log('face detector: picojs');
await save('https://raw.githubusercontent.com/tehnokv/picojs/master/pico.js', vendor('pico.js'));
await save('https://raw.githubusercontent.com/nenadmarkus/pico/master/rnt/cascades/facefinder',
           join(ROOT, 'extension', 'models', 'facefinder'));

// Voice fallback: Moonshine-tiny speech-to-text for browsers without Chrome's on-device
// recognizer (Brave never installs it). Runs in the offscreen document on the same
// transformers.js runtime as the NER model — no second runtime. q8 files, ~32MB total.
const ASR_REPO = 'onnx-community/moonshine-tiny-ONNX';
const ASR_DIR = 'moonshine-tiny'; // the id offscreen.js asks for
console.log(`voice model: ${ASR_REPO}`);
for (const f of [
  'config.json',
  'generation_config.json',
  'preprocessor_config.json',
  'special_tokens_map.json',
  'tokenizer.json',
  'tokenizer_config.json',
  'onnx/encoder_model_quantized.onnx',
  'onnx/decoder_model_merged_quantized.onnx',
]) {
  await save(`https://huggingface.co/${ASR_REPO}/resolve/main/${f}`, join(ROOT, 'extension', 'models', ASR_DIR, f));
}

// UI fonts. Extension pages may not load a stylesheet or font from a CDN, so the
// two variable faces theme.css asks for are vendored like everything else. Missing
// files are harmless: the stack falls back to the system UI / monospace face.
console.log('fonts: Inter + JetBrains Mono (variable, latin)');
await save('https://cdn.jsdelivr.net/npm/@fontsource-variable/inter@5/files/inter-latin-wght-normal.woff2',
           vendor('fonts/inter.woff2'));
await save('https://cdn.jsdelivr.net/npm/@fontsource-variable/jetbrains-mono@5/files/jetbrains-mono-latin-wght-normal.woff2',
           vendor('fonts/jetbrains-mono.woff2'));

console.log('\nready.');
