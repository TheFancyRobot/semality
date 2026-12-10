import { Context } from "effect";

type InferenceCall = (
  model: string,
  prompt: string,
  signal: AbortSignal,
  run: () => Promise<unknown>,
) => Promise<unknown>;

export const AttentionSchedule = Context.Reference<InferenceCall>(
  "semality/AttentionSchedule",
  {
    defaultValue: () => (_model, _prompt, _signal, run) => run(),
  },
);

// A bounded group of independent emails can have requests ready at the same
// time. Admit exactly one, preferring the loaded model and its current prompt.
export function serialModelSchedule(): InferenceCall {
  const waiting: {
    model: string;
    prompt: string;
    start: () => Promise<void>;
  }[] = [];
  let running = false,
    model = "",
    prompt = "";
  async function drain() {
    if (running) return;
    running = true;
    try {
      while (waiting.length) {
        const next =
          waiting.find((r) => r.model === model && r.prompt === prompt) ??
          waiting.find((r) => r.model === model) ??
          waiting[0];
        waiting.splice(waiting.indexOf(next), 1);
        model = next.model;
        prompt = next.prompt;
        await next.start();
      }
    } finally {
      running = false;
    }
  }
  return (model, prompt, signal, run) =>
    new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const entry = {
        model,
        prompt,
        start: async () => {
          signal.removeEventListener("abort", cancel);
          try {
            signal.throwIfAborted();
            resolve(await run());
          } catch (error) {
            reject(error);
          }
        },
      };
      function cancel() {
        const index = waiting.indexOf(entry);
        if (index >= 0) waiting.splice(index, 1);
        reject(signal.reason);
      }
      waiting.push(entry);
      signal.addEventListener("abort", cancel, { once: true });
      void drain();
    });
}
