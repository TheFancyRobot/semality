import { createHash } from "node:crypto";
import { Worker } from "node:worker_threads";
import { reviewInfo } from "./review/hybrid.js";

type Request = { timer: NodeJS.Timeout; resolve: (result: Uint8Array) => void; reject: (error: Error) => void };
let current: Worker | undefined;
let next = 0;
// The WASM bridge handles one message at a time. A waiting request receives
// its own execution deadline after the previous worker call has settled.
let queue = Promise.resolve();
export class ReviewTooLarge extends Error {}
const requests = new Map<number, Request>();

function service() {
  if (current) return current;
  const worker = new Worker(new URL("./review-hpke-worker.mjs", import.meta.url));
  current = worker;
  const failed = () => {
    if (current !== worker) return;
    current = undefined;
    for (const request of requests.values()) {
      clearTimeout(request.timer);
      request.reject(Error("Review encryption unavailable"));
    }
    requests.clear();
  };
  const retire = () => {
    failed();
    void worker.terminate();
  };
  worker.on("messageerror", retire);
  worker.on("error", failed);
  worker.on("exit", failed);
  worker.on("message", ({ id, result }: { id: number; result?: Uint8Array }) => {
    const request = requests.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    requests.delete(id);
    if (result) request.resolve(result);
    else request.reject(Error("Review encryption failed"));
    if (!requests.size) worker.unref();
  });
  return worker;
}

export function publicRecipient(keyId: string, encoded: string) {
  const key = Buffer.from(encoded, "base64url");
  if (key.length !== 1216 || key.toString("base64url") !== encoded ||
    keyId !== "pq1-" + createHash("sha256").update(key).digest("base64url")) throw Error("Invalid hybrid recipient");
  return key;
}

export async function sealHybridRecord(keyId: string, key: Uint8Array, tenant: string,
  principal: string, account: string, object: string, type: string, value: unknown, format: "srev2" | "srev2a" = "srev2") {
  const info = reviewInfo(keyId, tenant, principal, account, object, type);
  const payload = new TextEncoder().encode(JSON.stringify(value));
  if (payload.length > (8 << 20) - 1136) throw new ReviewTooLarge("Review too large");
  const send = () => new Promise<Uint8Array>((resolve, reject) => {
    const worker = service();
    const id = ++next;
    const timer = setTimeout(() => { if (current === worker) {
      current = undefined;
      requests.delete(id);
      reject(Error("Review encryption unavailable"));
      void worker.terminate();
    } }, 30_000);
    requests.set(id, { resolve, reject, timer });
    worker.ref();
    try {
      worker.postMessage({ id, key:Uint8Array.from(key), info, payload }, [payload.buffer]);
    } catch (error) {
      clearTimeout(timer);
      requests.delete(id);
      if (!requests.size) worker.unref();
      reject(error);
    }
  });
  const submitted = queue.then(send);
  queue = submitted.then(() => {}, () => {});
  const result = await submitted;
  return format + "." + keyId + "." + Buffer.from(result).toString("base64url");
}
