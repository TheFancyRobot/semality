import { createHash } from "node:crypto";
import { Config, Effect, Redacted } from "effect";
import { failure, GatewayError } from "./errors.ts";

type Task = "CLASSIFIER" | "EMBEDDING";
export type EmbeddingPurpose = "document" | "query";
/** Cloud adapters receive a checked deadline and sanitized inputs. */
export interface CloudAdapter {
  identity: string;
  findings(
    request: {
      system: string;
      prompt: string;
      email: string;
      schema: object;
      format: "schema" | "json" | "prompt";
      maxTokens?: number;
    },
    signal: AbortSignal,
    send?: typeof fetch,
  ): Promise<unknown>;
  embed(
    input: string,
    purpose: EmbeddingPurpose,
    signal: AbortSignal,
    send?: typeof fetch,
  ): Promise<unknown>;
}

type Preset = {
  chat?: string;
  embed?: string;
  key?: string;
  local?: boolean;
};

// URLs are complete operation endpoints. An empty endpoint requires an operator-supplied URL.
const v1 = (base: string) => ({
  chat: base + "/chat/completions",
  embed: base + "/embeddings",
});
const ollama = { ...v1("http://127.0.0.1:11434/v1"), local: true };
const presets: Record<string, Preset> = {
  local: ollama,
  ollama,
  lmstudio: { ...v1("http://127.0.0.1:1234/v1"), local: true },
  vllm: { ...v1("http://127.0.0.1:8000/v1"), local: true },
  llamacpp: { ...v1("http://127.0.0.1:8080/v1"), local: true },
  tei: { embed: "http://127.0.0.1:8080/v1/embeddings", local: true },
  compatible: { chat: "", embed: "" },
  litellm: v1("http://127.0.0.1:4000/v1"),
  openai: { ...v1("https://api.openai.com/v1"), key: "OPENAI_API_KEY" },
  azure: { chat: "", embed: "", key: "AZURE_OPENAI_API_KEY" },
  anthropic: {
    chat: "https://api.anthropic.com/v1/messages",
    key: "ANTHROPIC_API_KEY",
  },
  gemini: {
    ...v1("https://generativelanguage.googleapis.com/v1beta/openai"),
    key: "GEMINI_API_KEY",
  },
  mistral: { ...v1("https://api.mistral.ai/v1"), key: "MISTRAL_API_KEY" },
  cohere: {
    chat: "https://api.cohere.com/v2/chat",
    embed: "https://api.cohere.com/v2/embed",
    key: "COHERE_API_KEY",
  },
  voyage: {
    embed: "https://api.voyageai.com/v1/embeddings",
    key: "VOYAGE_API_KEY",
  },
  jina: { embed: "https://api.jina.ai/v1/embeddings", key: "JINA_API_KEY" },
  groq: {
    chat: "https://api.groq.com/openai/v1/chat/completions",
    key: "GROQ_API_KEY",
  },
  deepseek: {
    chat: "https://api.deepseek.com/chat/completions",
    key: "DEEPSEEK_API_KEY",
  },
  xai: { chat: "https://api.x.ai/v1/chat/completions", key: "XAI_API_KEY" },
  deepinfra: {
    ...v1("https://api.deepinfra.com/v1/openai"),
    key: "DEEPINFRA_API_KEY",
  },
  cerebras: {
    chat: "https://api.cerebras.ai/v1/chat/completions",
    key: "CEREBRAS_API_KEY",
  },
  openrouter: {
    ...v1("https://openrouter.ai/api/v1"),
    key: "OPENROUTER_API_KEY",
  },
  together: { ...v1("https://api.together.ai/v1"), key: "TOGETHER_API_KEY" },
  fireworks: {
    ...v1("https://api.fireworks.ai/inference/v1"),
    key: "FIREWORKS_API_KEY",
  },
  huggingface: {
    chat: "https://router.huggingface.co/v1/chat/completions",
    key: "HF_TOKEN",
  },
};

/**
 * Resolve the configured inference destination for this task across the deployment.
 * The returned identity excludes credentials and distinguishes incompatible indexes.
 */
export const inferenceBackend = (task: Task) =>
  Effect.gen(function* () {
    const chat = task === "CLASSIFIER";
    const provider = yield* Config.String(task + "_PROVIDER").pipe(
      Config.withDefault("local"),
    );
    const preset = Object.hasOwn(presets, provider)
      ? presets[provider]
      : undefined;
    const cloud = provider === "bedrock" || provider === "vertex";
    if (!cloud && !preset)
      return yield* failure(500, "unsupported_inference_provider");
    const modelSetting = Config.NonEmptyString(task + "_MODEL");
    const model = yield* provider === "local" || provider === "ollama"
      ? modelSetting.pipe(
          Config.withDefault(chat ? "gemma2:2b" : "all-minilm:latest"),
        )
      : modelSetting;
    function startRequest(
      _tenant: string | undefined,
      signal: AbortSignal,
      timeout = chat ? 55000 : 10000,
    ) {
      return AbortSignal.any([
        signal,
        AbortSignal.timeout(timeout),
      ]);
    }
    if (cloud) {
      const override = yield* Config.String(task + "_URL").pipe(
        Config.withDefault(""),
      );
      if (override) return yield* failure(500, "invalid_inference_endpoint");
      const native: CloudAdapter =
        provider === "bedrock"
          ? yield* Effect.flatMap(
              Effect.promise(() => import("./inference/bedrock.ts")),
              (m) => m.bedrockAdapter(model, !chat),
            )
          : yield* Effect.flatMap(
              Effect.promise(() => import("./inference/vertex.ts")),
              (m) => m.vertexAdapter(model),
            );
      return {
        provider,
        model,
        identity: native.identity,
        legacy: false,
        local: false,
        native,
        startRequest,
      };
    }
    const defaultUrl = chat ? preset?.chat : preset?.embed;
    if (!preset || defaultUrl === undefined)
      return yield* failure(500, "unsupported_inference_provider");
    const localOllama = provider === "ollama" || provider === "local";
    const configuredProxy = localOllama ? yield* Config.String("INFERENCE_PROXY_ORIGIN").pipe(Config.withDefault("")) : "";
    const proxy = configuredProxy && URL.canParse(configuredProxy) ? new URL(configuredProxy) : null;
    if (configuredProxy && (!proxy || proxy.origin !== configuredProxy ||
      proxy.protocol !== "http:" || proxy.hostname !== "127.0.0.1"))
      return yield* failure(500, "invalid_inference_endpoint");
    const endpoint = yield* Config.String(task + "_URL").pipe(
      Config.withDefault(proxy ? new URL(chat ? "/v1/chat/completions" : "/v1/embeddings", proxy).href : defaultUrl),
    );
    const url = URL.canParse(endpoint) ? new URL(endpoint) : null;
    if (!url || url.username || url.password || url.search || url.hash)
      return yield* failure(500, "invalid_inference_endpoint");
    const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (preset.local && !loopback)
      return yield* failure(
        500,
        chat
          ? "local_classifier_required"
          : "local_embedding_endpoint_required",
      );
    if (url.protocol !== "https:" && !(loopback && url.protocol === "http:"))
      return yield* failure(500, "invalid_inference_endpoint");
    if (proxy && (url.origin !== proxy.origin || !(chat
      ? url.pathname === "/api/chat" || url.pathname === "/v1/chat/completions"
      : url.pathname === "/v1/embeddings")))
      return yield* failure(500, "invalid_inference_endpoint");

    // Ambient provider credentials belong only to the preset destination. Endpoint
    // overrides use an explicitly supplied task key (including private gateways).
    const conventionalKey =
      endpoint === defaultUrl ||
      (provider === "azure" && url.hostname.endsWith(".openai.azure.com"))
        ? preset.key
        : undefined;
    const secret = proxy ? yield* Config.Redacted("INFERENCE_PROXY_TOKEN") : yield* Config.Redacted(task + "_API_KEY").pipe(
      Config.orElse(() =>
        conventionalKey
          ? Config.Redacted(conventionalKey).pipe(
              Config.withDefault(Redacted.make("")),
            )
          : Config.succeed(Redacted.make("")),
      ),
    );
    if (proxy && !/^[a-f0-9]{64}$/.test(Redacted.value(secret)))
      return yield* failure(500, "inference_api_key_required");
    if (preset.key && !Redacted.value(secret))
      return yield* failure(500, "inference_api_key_required");
    const legacy =
      (provider === "local" || provider === "ollama") &&
      url.href === (chat ? ollama.chat : ollama.embed);
    const identity = legacy
      ? model
      : provider +
        "/" +
        createHash("sha256").update(url.href).digest("hex").slice(0, 16) +
        "/" +
        model;
    const destination = url.href;
    const ollamaChat = chat && (provider === "local" || provider === "ollama") &&
      url.pathname.endsWith("/api/chat");
    // A cold start in the isolated runtime can spend most of the request loading weights.
    const chatTimeout = ollamaChat || (chat && proxy) ? 120000 : undefined;
    async function post(
      body: object,
      tenant: string | undefined,
      signal: AbortSignal,
      send: typeof fetch = globalThis.fetch,
    ) {
      const deadline = startRequest(tenant, signal, chatTimeout);
      const headers = new Headers({ "content-type": "application/json" });
      const key = Redacted.value(secret);
      if (provider === "anthropic") {
        headers.set("x-api-key", key);
        headers.set("anthropic-version", "2023-06-01");
      } else if (key) headers.set("authorization", "Bearer " + key);
      return send(destination, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(body),
        signal: deadline,
      });
    }
    return { provider, model, identity, legacy, post, ollamaChat, local: loopback && !!preset.local };
  });
export type Backend = Effect.Success<ReturnType<typeof inferenceBackend>>;

export function isClassificationInputTooLong(error: unknown): boolean {
  return error instanceof GatewayError && error.code === "classification_input_too_long";
}

/** Translate the sanitized excerpt and classification schema into the provider's wire format. */
export async function requestFindings(
  backend: Backend,
  system: string,
  text: string,
  schema: object,
  format: "schema" | "json" | "prompt",
  tenant: string | undefined,
  signal: AbortSignal,
  options: { reasoningEffort?: "none" | "low"; maxTokens?: number; contextLength?: number; send?: typeof fetch } = {},
): Promise<unknown> {
  const { model, provider } = backend;
  const prompt =
    format === "schema"
      ? system
      : system +
        "\nReturn only a JSON object conforming to " +
        JSON.stringify(schema);
  const user = { role: "user", content: JSON.stringify({ email: text }) };
  if (backend.native)
    return backend.native.findings(
      { system, prompt, email: user.content, schema, format, maxTokens: options.maxTokens },
      backend.startRequest(tenant, signal),
      options.send,
    );
  const messages = [{ role: "system", content: prompt }, user];
  let body: object;
  if (backend.ollamaChat) {
    body = {
      model,
      messages,
      stream: false,
      truncate: false,
      shift: false,
      ...(format !== "prompt" && { format: format === "schema" ? schema : "json" }),
      ...(options.reasoningEffort && { think: options.reasoningEffort === "low" }),
      options: {
        temperature: 0,
        num_predict: options.maxTokens ?? 600,
        ...(options.contextLength && { num_ctx: options.contextLength }),
      },
    };
  } else if (provider === "anthropic") {
    body = {
      model,
      max_tokens: 1024,
      system,
      messages: [user],
      tools: [
        {
          name: "mail_categories",
          description: "Return supported labels and evidence.",
          input_schema: schema,
        },
      ],
      tool_choice: { type: "tool", name: "mail_categories" },
    };
  } else {
    const response_format =
      format === "schema" && provider === "cohere"
        ? { type: "json_object", schema }
        : format === "schema"
          ? {
              type: "json_schema",
              json_schema: { name: "mail_categories", strict: true, schema },
            }
          : format === "json"
            ? { type: "json_object" }
            : undefined;
    const budget =
      provider === "openai" || provider === "azure"
        ? { max_completion_tokens: 2048 }
        : { max_tokens: 1024 };
    body = {
      model,
      messages,
      stream: false,
      response_format,
      ...(provider === "ollama" && options.reasoningEffort && { reasoning_effort: options.reasoningEffort }),
      ...budget,
      ...(provider === "local" || provider === "ollama"
        ? { temperature: 0, max_tokens: options.maxTokens ?? 600 }
        : {}),
    };
  }
  const res = await backend.post(body, tenant, signal, options.send);
  if (!res.ok) {
    if (res.status === 413) throw failure(413, "classification_input_too_long");
    if (res.status === 400) {
      const detail = await res.json().catch(() => null);
      const message = detail?.error?.message ?? detail?.message ?? detail?.error;
      if (typeof message === "string" && /context[_ ](?:length|size)|input (?:is )?too long|too many (?:input )?tokens/i.test(message))
        throw failure(413, "classification_input_too_long");
    }
    throw Error("classification_unavailable");
  }
  const result = await res.json();
  if (provider === "anthropic")
    return result.content?.find(
      (part: { type: string; name?: string }) =>
        part.type === "tool_use" && part.name === "mail_categories",
    )?.input;
  if (backend.ollamaChat) return JSON.parse(result.message.content);
  const content =
    provider === "cohere"
      ? result.message.content[0].text
      : result.choices[0].message.content;
  return JSON.parse(content);
}

/** Embed a document or a query. Retrieval-trained models can require a distinct input type for each. */
export async function requestEmbedding(
  backend: Backend,
  input: string,
  purpose: EmbeddingPurpose,
  tenant: string | undefined,
  signal: AbortSignal,
  send?: typeof fetch,
): Promise<unknown> {
  const { model, provider } = backend;
  if (backend.native)
    return backend.native.embed(
      input,
      purpose,
      backend.startRequest(tenant, signal),
      send,
    );
  const body =
    provider === "cohere"
      ? {
          model,
          texts: [input],
          input_type: "search_" + purpose,
          embedding_types: ["float"],
          truncate: "NONE",
        }
      : provider === "voyage"
        ? { model, input: [input], input_type: purpose, truncation: false }
        : { model, input: provider === "jina" ? [input] : input };
  const res = await backend.post(body, tenant, signal, send);
  if (!res.ok) {
    if (res.status === 400 || res.status === 413) {
      const detail = await res.json().catch(() => null);
      const message =
        detail?.error?.message ?? detail?.message ?? detail?.error;
      if (
        res.status === 413 ||
        (typeof message === "string" &&
          /input length exceeds|exceed(?:ed|s)? (?:the |maximum )?context length|maximum context length/i.test(
            message,
          ))
      )
        throw failure(413, "embedding_input_too_long");
    }
    throw Error("semantic_index_unavailable");
  }
  const result = await res.json();
  return provider === "cohere"
    ? result.embeddings.float[0]
    : result.data[0].embedding;
}
