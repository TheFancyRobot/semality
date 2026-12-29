import { AsyncLocalStorage } from "node:async_hooks";
import {
  BedrockRuntimeClient,
  ConverseCommand,
  InvokeModelCommand,
  type ToolInputSchema,
} from "@aws-sdk/client-bedrock-runtime";
import { FetchHttpHandler } from "@smithy/fetch-http-handler";
import { Config, Effect } from "effect";
import { failure } from "../errors.ts";
import type { CloudAdapter } from "../inference.ts";

/**
 * Create a regional Bedrock Runtime client. The AWS SDK signs requests using
 * its credential chain, including refreshable role credentials. Constructing
 * the adapter does not load credentials or send mailbox data.
 */
export const bedrockAdapter = (model: string, embedding: boolean) =>
  Effect.gen(function* () {
    const region = yield* Config.NonEmptyString("AWS_REGION").pipe(
      Config.orElse(() => Config.NonEmptyString("AWS_DEFAULT_REGION")),
    );
    if (!/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region))
      return yield* failure(500, "invalid_bedrock_region");
    const titan = /^amazon\.titan-embed-text-v(?:1|2:0)$/.test(model);
    const cohere = /^cohere\.embed-(?:english|multilingual)-v3(?::0)?$/.test(
      model,
    );
    if (embedding && !titan && !cohere)
      return yield* failure(500, "unsupported_bedrock_embedding_model");
    const domain = region.startsWith("cn-")
      ? "amazonaws.com.cn"
      : "amazonaws.com";
    // Keep each request’s transport isolated while the shared SDK client signs it.
    const transports = new AsyncLocalStorage<typeof fetch>();
    const client = new BedrockRuntimeClient({
      region,
      endpoint: `https://bedrock-runtime.${region}.${domain}`,
      maxAttempts: 1,
      requestHandler: new FetchHttpHandler({
        requestInit: () => ({ redirect: "error" }),
        customFetch: (input, init) => {
          const send = transports.getStore();
          if (!send) throw failure(503, embedding ? "semantic_index_unavailable" : "classification_unavailable");
          return send(input, init);
        },
      }),
    });
    return {
      identity: JSON.stringify(["bedrock", region, model]),
      async findings({ system, prompt, email, schema, format }, signal, send = globalThis.fetch) {
        const result = await transports.run(send, () => client.send(
          new ConverseCommand({
            modelId: model,
            system: [{ text: format !== "prompt" ? system : prompt }],
            messages: [{ role: "user", content: [{ text: email }] }],
            inferenceConfig: { maxTokens: 1024 },
            ...(format !== "prompt"
              ? {
                  toolConfig: {
                    tools: [
                      {
                        toolSpec: {
                          name: "mail_categories",
                          description: "Return supported labels and evidence.",
                          inputSchema: {
                            json: schema as ToolInputSchema.JsonMember["json"],
                          },
                        },
                      },
                    ],
                    toolChoice: { tool: { name: "mail_categories" } },
                  },
                }
              : {}),
          }),
          { abortSignal: signal },
        ));
        const content = result.output?.message?.content ?? [];
        if (format !== "prompt")
          return content.find(
            (block) => block.toolUse?.name === "mail_categories",
          )?.toolUse?.input;
        return JSON.parse(content.map((block) => block.text ?? "").join(""));
      },
      async embed(input, purpose, signal, send = globalThis.fetch) {
        const body = titan
          ? { inputText: input }
          : {
              texts: [input],
              input_type: "search_" + purpose,
              truncate: "NONE",
            };
        try {
          const result = await transports.run(send, () => client.send(
            new InvokeModelCommand({
              modelId: model,
              contentType: "application/json",
              accept: "application/json",
              body: new TextEncoder().encode(JSON.stringify(body)),
            }),
            { abortSignal: signal },
          ));
          const data = JSON.parse(new TextDecoder().decode(result.body));
          return titan ? data.embedding : data.embeddings[0];
        } catch (error) {
          if (
            error instanceof Error &&
            error.name === "ValidationException" &&
            /input (?:is )?too (?:long|large)|too many (?:input )?tokens|maximum (?:input |context )?length/i.test(
              error.message,
            )
          )
            throw failure(413, "embedding_input_too_long");
          throw error;
        }
      },
    } satisfies CloudAdapter;
  });
