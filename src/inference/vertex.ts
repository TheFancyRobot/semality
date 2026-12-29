import { GoogleAuth } from "google-auth-library";
import { Config, Effect } from "effect";
import { failure } from "../errors.ts";
import type { CloudAdapter } from "../inference.ts";

/** Scope the Google OAuth credential and the embedding identity to the configured
 * publisher model endpoint. ADC supplies and refreshes authorization headers. */
export const vertexAdapter = (model: string) =>
  Effect.gen(function* () {
    const project = yield* Config.NonEmptyString("GOOGLE_CLOUD_PROJECT");
    const location = yield* Config.NonEmptyString("GOOGLE_CLOUD_LOCATION").pipe(
      Config.withDefault("us-central1"),
    );
    if (
      !/^[a-z0-9][a-z0-9-]*$/.test(project) ||
      !/^[a-z][a-z0-9-]*$/.test(location) ||
      !/^[A-Za-z0-9][A-Za-z0-9._@-]*$/.test(model)
    )
      return yield* failure(500, "invalid_vertex_model_endpoint");
    const host =
      (location === "global" ? "" : location + "-") +
      "aiplatform.googleapis.com";
    const url = `https://${host}/v1/projects/${project}/locations/${location}/publishers/google/models/${model}`;
    const auth = new GoogleAuth({
      projectId: project,
      scopes: ["https://www.googleapis.com/auth/cloud-platform"],
    });
    async function invoke(
      operation: "generateContent" | "predict",
      body: object,
      signal: AbortSignal,
      send: typeof fetch = globalThis.fetch,
    ) {
      signal.throwIfAborted();
      const endpoint = url + ":" + operation;
      const headers = await auth.getRequestHeaders(endpoint);
      signal.throwIfAborted();
      headers.set("content-type", "application/json");
      const res = await send(endpoint, {
        method: "POST",
        headers,
        redirect: "error",
        signal,
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        if (
          operation === "predict" &&
          (res.status === 413 || res.status === 400)
        ) {
          const message: unknown = (await res.json().catch(() => null))?.error
            ?.message;
          if (
            res.status === 413 ||
            (typeof message === "string" &&
              /too many tokens|exceeds?.*(?:token limit|tokens|maximum length)|input (?:is )?too long/i.test(
                message,
              ))
          )
            throw failure(413, "embedding_input_too_long");
        }
        throw Error("vertex_inference_unavailable");
      }
      return res.json();
    }
    return {
      identity: JSON.stringify(["vertex", project, location, model]),
      async findings({ system, prompt, email, schema, format }, signal, send) {
        const data = await invoke(
          "generateContent",
          {
            systemInstruction: {
              parts: [{ text: format === "schema" ? system : prompt }],
            },
            contents: [{ role: "user", parts: [{ text: email }] }],
            generationConfig: {
              maxOutputTokens: 2048,
              ...(format !== "prompt"
                ? { responseMimeType: "application/json" }
                : {}),
              ...(format === "schema" ? { responseJsonSchema: schema } : {}),
            },
          },
          signal,
          send,
        );
        const parts = data.candidates?.[0]?.content?.parts ?? [];
        return JSON.parse(
          parts
            .filter((part: { thought?: boolean }) => !part.thought)
            .map((part: { text?: string }) => part.text ?? "")
            .join(""),
        );
      },
      async embed(input, purpose, signal, send) {
        const data = await invoke(
          "predict",
          {
            instances: [
              {
                content: input,
                task_type:
                  purpose === "query"
                    ? "RETRIEVAL_QUERY"
                    : "RETRIEVAL_DOCUMENT",
              },
            ],
            parameters: { autoTruncate: false },
          },
          signal,
          send,
        );
        return data.predictions[0].embeddings.values;
      },
    } satisfies CloudAdapter;
  });
