// This same-origin worker is the only browser asset that instantiates Go WASM.
import "./vendor/hpke/wasm_exec.js";

const ready = (async () => {
  const runtime = new globalThis.Go();
  const { instance } = await WebAssembly.instantiateStreaming(
    fetch("/review/vendor/hpke/review.wasm", { credentials: "same-origin" }),
    runtime.importObject,
  );
  const running = runtime.run(instance);
  running.catch(() => self.close());
  if (typeof globalThis.semalityHPKE !== "function") throw Error("Review encryption unavailable");
})();
self.onmessage = async ({ data }) => {
  const { id, op, key, info, payload } = data;
  try {
    await ready;
    const result = globalThis.semalityHPKE(op, key, info, payload);
    if (!result) throw Error();
    self.postMessage({ id, result });
    if (result instanceof Uint8Array) result.fill(0);
    else result.seed.fill(0);
  } catch {
    self.postMessage({ id, error: true });
  } finally {
    key?.fill(0);
    payload?.fill(0);
  }
};
