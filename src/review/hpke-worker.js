// This same-origin worker is the only browser asset that instantiates Go WASM.
import "./vendor/hpke/wasm_exec.js";

function retire() {
  self.postMessage({ unavailable: true });
  self.close();
}
const ready = (async () => {
  const runtime = new globalThis.Go();
  const { instance } = await WebAssembly.instantiateStreaming(
    fetch("/review/vendor/hpke/review.wasm", { credentials: "same-origin" }),
    runtime.importObject,
  );
  const running = runtime.run(instance);
  void running.then(retire, retire);
  if (typeof globalThis.semalityHPKE !== "function") throw Error("Review encryption unavailable");
  return true;
})().catch(() => { retire(); return false; });
self.onmessage = async ({ data }) => {
  const { id, op, key, info, payload } = data;
  try {
    if (!await ready) return;
    const result = globalThis.semalityHPKE(op, key, info, payload);
    if (!result) throw Error();
    if (result instanceof Uint8Array) self.postMessage({ id, result }, { transfer: [result.buffer] });
    else {
      self.postMessage({ id, result });
      result.seed.fill(0);
    }
  } catch {
    self.postMessage({ id, error: true });
  } finally {
    key?.fill(0);
    payload?.fill(0);
  }
};
