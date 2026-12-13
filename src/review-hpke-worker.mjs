import { parentPort } from "node:worker_threads";
import { readFile } from "node:fs/promises";
import "./review/vendor/hpke/wasm_exec.js";

const runtime = new globalThis.Go();
const bytes = await readFile(new URL("./review/vendor/hpke/review.wasm", import.meta.url));
const { instance } = await WebAssembly.instantiate(bytes, runtime.importObject);
void runtime.run(instance).then(() => process.exit(1), () => process.exit(1));
parentPort.on("message", ({ id, key, info, payload }) => {
  try {
    const result = globalThis.semalityHPKE("seal", key, info, payload);
    if (!result) throw Error();
    parentPort.postMessage({ id, result }, [result.buffer]);
  } catch {
    parentPort.postMessage({ id, error: true });
  } finally {
    payload.fill(0);
  }
});
