# Inference providers

## Configure the system provider in the dashboard

Sign in as a **superadmin** and open **Instance → Inference settings**. These settings apply across the deployment.

1. In **Connection**, choose the API protocol and enter the base URL and any required API key. Use the full API base for an OpenAI-compatible server, such as `http://inference.lan:8000/v1`. The standard Anthropic Messages base URL is `https://api.anthropic.com`.
   A blank key uses the saved key only for the same protocol and URL.
2. Choose **Test connection**. Semality locks the fields while it requests the provider’s model list. The button turns green and reads **Connected** on success. A failure shows its reason beside the endpoint. After a successful test of changed settings, enter your sign-in password and choose **Save connection**. Changing the protocol, URL or key requires another test. You can test the saved connection at any time without saving it again.
3. Open **Model selections**. Semality fetches the provider’s model list with the saved credentials. Choose a chat model for Action Items, summaries, reports and indexed classification. You can also select a second reviewer and, for OpenAI-compatible connections, an embedding model and its native vector width. **Save model selections** becomes available when a model or the embedding dimensions differ from the saved values. Reverting the edits disables it again. Enter your password to save. A new connection needs a chat model before it can run chat inference. Leaving embeddings empty keeps keyword search available.
4. Use **Refresh models** after installing or enabling a model. A saved model missing from the list stays selected. Its row shows an unavailable notice with **View details** for the reason and recovery steps. If discovery fails, the explanation appears beside **Refresh models** and saved choices are marked **Unverified**.

A successful connection test confirms catalog access. A mailbox sync also needs the server to run the selected chat model and any second reviewer. If sync reports an Action Items model failure, refresh **Model selections**, check that the server can run those IDs, then retry the sync. For a size notice in Action Items, open **Review coverage**. [Action Items size notices](action-items-training.md#understand-size-notices-in-action-items)

New work picks up saved changes without a restart. **Restore deployment settings** on the Connection page removes the saved provider and model selections.

The database stores the connection encrypted under the deployment content key. A saved API key is write-only in Administration. A blank key field retains it when editing the same protocol and URL. A destination change requires entering any needed key again. An HTTP connection sends traffic in cleartext on that link.

On an existing personal installation, run `npm run mailbox:migrate` when installing this version and restart the services with the updated code. If you change embedding models or endpoints, run `npm run mailbox:reembed` to queue existing vectors for the new embedding space.

## Configure deployment defaults

The deployment profile can select the indexed classifier and embedding provider independently. For example, Semality can classify with Anthropic and search with local Ollama embeddings. Regex-only classification skips the classification provider entirely.

Put the settings in both `.secrets/mailbox/api.env` and `.secrets/mailbox/worker.env`, or export them into both processes. The API uses them for on-demand classification and query embeddings. The worker uses them for stored classifications and document embeddings.

This example pairs Anthropic classification with OpenAI embeddings. Replace the example values with a model available to your account and supply your keys.

```dotenv
CLASSIFIER_PROVIDER=anthropic
CLASSIFIER_MODEL=<Anthropic model ID>
ANTHROPIC_API_KEY=<secret>

EMBEDDING_PROVIDER=openai
EMBEDDING_MODEL=text-embedding-3-small
EMBEDDING_DIMENSIONS=1536
OPENAI_API_KEY=<secret>
```

Restart the API and worker after changing settings. For an existing personal database run `npm run mailbox:migrate` first. When switching embedding spaces, run `npm run mailbox:reembed` to queue the mailbox's previously indexed messages. The running worker processes them. New databases install the migration during setup. Keyword search remains available while the vectors rebuild.

## Select a deployment profile

A superadmin can choose the provider configuration for indexed classification and embeddings in **Administration → System settings → Change profile**. The `default` profile reads the existing deployment settings. To offer another profile, add its name to `INFERENCE_PROFILES` and define its connections in the API, dashboard and worker environments. For the personal mailbox service, put the values in `.secrets/mailbox/inference.env`. For example, this profile uses two models served by LM Studio.

```dotenv
INFERENCE_PROFILES=studio
INFERENCE_STUDIO_CLASSIFIER_PROVIDER=lmstudio
INFERENCE_STUDIO_CLASSIFIER_MODEL=<chat model ID>
INFERENCE_STUDIO_EMBEDDING_PROVIDER=lmstudio
INFERENCE_STUDIO_EMBEDDING_MODEL=<embedding model ID>
INFERENCE_STUDIO_EMBEDDING_DIMENSIONS=384
```

Use comma-separated lowercase profile names. Prefix task-specific URLs, keys, models, classifier output format and embedding dimensions with `INFERENCE_<UPPERCASE_NAME>_`. Provider-specific credentials and the host's inference proxy retain their usual configuration. Only profile names appear in Administration. Restart services after adding profiles and again after selecting a different profile. Run `npm run mailbox:reembed` when changing embedding spaces.

Before removing an active profile from `INFERENCE_PROFILES`, select its replacement in Administration. A process that starts with an unlisted saved profile fails with `unknown_inference_profile` before it contacts a provider. To recover, restore the profile name and its connection settings, restart the dashboard, then select the replacement.

## Provider selection

Use the identifier in the `CLASSIFIER_PROVIDER` or `EMBEDDING_PROVIDER` setting. Supply a model or deployment ID for each selected task. Providers with both operations generally use different models for each one. Check the provider's model catalog for access in your account.

| Provider identifiers | Classification | Embeddings | Connection |
|---|---|---|---|
| `local`, `ollama` | Yes | Yes | Ollama OpenAI-compatible API on localhost port 11434. Defaults to `gemma2:2b` and `all-minilm:latest`. |
| `lmstudio`, `vllm`, `llamacpp` | Yes | Yes | Loopback server on port 1234, 8000, or 8080 respectively. Start it with a model supporting the desired operation. |
| `tei` | — | Yes | Hugging Face Text Embeddings Inference on loopback port 8080. |
| `openai`, `gemini`, `mistral`, `openrouter`, `together`, `fireworks`, `deepinfra` | Yes | Yes | Built-in OpenAI-compatible endpoint for each provider. |
| `azure` | Yes | Yes | Set the full Azure OpenAI v1 operation URL and use the deployment name as the model. |
| `bedrock` | Bedrock Converse | Titan Text Embeddings G1/V2 and Cohere Embed v3 | AWS SDK credential chain and regional Bedrock Runtime endpoint. |
| `vertex` | Google Gemini publisher models | Google text embedding models supporting `:predict` | Vertex AI REST API and Google Application Default Credentials. |
| `anthropic` | Yes | — | Anthropic Messages API with a tool schema for structured findings. |
| `cohere` | Yes | Yes | Cohere Chat v2 and Embed v2. Semality supplies the query or document input type. |
| `groq`, `deepseek`, `xai`, `cerebras`, `huggingface` | Yes | — | Hosted chat endpoints. `huggingface` uses the Hugging Face inference router. |
| `voyage`, `jina` | — | Yes | Hosted embeddings. Voyage receives the query or document input type. |
| `compatible` | Yes | Yes | Supply the full URL of an OpenAI-compatible operation for another server, gateway, or hosted endpoint. |
| `litellm` | Yes | Yes | OpenAI-compatible LiteLLM proxy on loopback port 4000 by default. Use a configured gateway model alias. |

The Gemini preset uses Google's OpenAI-compatible API. For Azure, use endpoints such as `https://RESOURCE.openai.azure.com/openai/v1/chat/completions` and `https://RESOURCE.openai.azure.com/openai/v1/embeddings`. [Google API reference](https://ai.google.dev/gemini-api/docs/openai) · [Azure v1 API reference](https://learn.microsoft.com/en-us/azure/foundry/openai/api-version-lifecycle)

### Direct Amazon Bedrock

Set the following in the API and worker environments, replacing the classifier model or inference profile with one enabled in your AWS account. The worker and API use the AWS SDK credential chain. For development this can be a named profile selected by `AWS_PROFILE`; deployed processes can use an IAM role. Grant `bedrock:InvokeModel` on the models or inference profiles you select. [AWS credential setup](https://docs.aws.amazon.com/sdk-for-javascript/v3/developer-guide/setting-credentials-node.html) · [Bedrock Converse](https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html)

```dotenv
AWS_REGION=us-east-1
CLASSIFIER_PROVIDER=bedrock
CLASSIFIER_MODEL=<Converse model ID or inference profile ID>
EMBEDDING_PROVIDER=bedrock
EMBEDDING_MODEL=amazon.titan-embed-text-v2:0
EMBEDDING_DIMENSIONS=1024
```

Bedrock classification uses Converse. The default prompt requests a JSON object. Set `CLASSIFIER_OUTPUT=schema` or `json` for models supporting forced tool use; Semality supplies the classification schema as the input to a single tool. Embeddings use InvokeModel. Supported IDs include `amazon.titan-embed-text-v1`, `amazon.titan-embed-text-v2:0`, `cohere.embed-english-v3`, and `cohere.embed-multilingual-v3`. Cohere receives a distinct input type for indexed documents and queries. [Titan embedding request formats](https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-titan-embed-text.html) · [Cohere Embed on Bedrock](https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-embed-v3.html)

### Direct Google Vertex AI

Enable the Vertex AI API in the target project. Give the runtime identity permission to invoke the selected publisher models, for example through the Vertex AI User role. For local development, `gcloud auth application-default login` creates Application Default Credentials. On Google Cloud the runtime can use an attached service account. Semality obtains fresh authorization headers through Google's auth library. [Application Default Credentials](https://cloud.google.com/docs/authentication/application-default-credentials)

```dotenv
GOOGLE_CLOUD_PROJECT=<your-project-id>
GOOGLE_CLOUD_LOCATION=us-central1
CLASSIFIER_PROVIDER=vertex
CLASSIFIER_MODEL=<Gemini publisher model ID available in that location>
CLASSIFIER_OUTPUT=json
EMBEDDING_PROVIDER=vertex
EMBEDDING_MODEL=gemini-embedding-001
EMBEDDING_DIMENSIONS=3072
```

The adapter uses `generateContent` for classification and `predict` for text embeddings. It distinguishes retrieval queries from documents and disables automatic input truncation. Choose a location serving the selected models. The default is `us-central1`; `global` selects Google's global endpoint for models that support it. [Vertex locations](https://cloud.google.com/vertex-ai/generative-ai/docs/learn/locations) · [Vertex text embeddings](https://cloud.google.com/vertex-ai/generative-ai/docs/model-reference/text-embeddings-api)

Both native adapters derive their HTTPS destination from the cloud settings and use the cloud credential chain. Use the task's model and provider settings with these adapters; leave its URL override unset. Moving an existing embedding index from a gateway to a native adapter changes its identity. Run `npm run mailbox:reembed` after switching.

### LiteLLM gateway

Point Semality at your existing LiteLLM proxy for classification, embeddings, or both. You choose the upstream providers, credentials, model aliases, and routing in LiteLLM. Semality sends the configured alias to the proxy.

| Semality setting | Classification | Embeddings |
|---|---|---|
| Provider | `CLASSIFIER_PROVIDER=litellm` | `EMBEDDING_PROVIDER=litellm` |
| Model alias | `CLASSIFIER_MODEL` | `EMBEDDING_MODEL` |
| Full endpoint URL (optional) | `CLASSIFIER_URL` | `EMBEDDING_URL` |
| Proxy key (if required) | `CLASSIFIER_API_KEY` | `EMBEDDING_API_KEY` |

By default, Semality calls `http://127.0.0.1:4000/v1/chat/completions` and `http://127.0.0.1:4000/v1/embeddings`. For embeddings, set `EMBEDDING_DIMENSIONS` to the width returned by your alias. If you switch that alias to a different embedding space, give it a new alias in Semality and run `npm run mailbox:reembed` so search uses compatible vectors.

## Credentials, routing, and model output

- `CLASSIFIER_API_KEY` and `EMBEDDING_API_KEY` take precedence for their respective operations. At a named provider's standard endpoint, the adapter also reads its conventional key, including `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `COHERE_API_KEY`, `VOYAGE_API_KEY`, and `HF_TOKEN`. Azure's standard resource domains can use `AZURE_OPENAI_API_KEY`. For a custom destination, supply its key explicitly.
- `CLASSIFIER_URL` and `EMBEDDING_URL` are **complete operation URLs**. For example, a private embedding gateway might use `https://inference.example.org/v1/embeddings`. Remote endpoints require HTTPS. Loopback accepts HTTP. Credentials go in headers and redirects are disabled.
- Document classification and embeddings require a redacted source. Query embeddings require local PII analysis.
- `CLASSIFIER_OUTPUT=prompt` asks the model for JSON and validates it locally. It is the default for hosted providers. `json` requests JSON-object mode, and `schema` requests provider-enforced structured output for compatible models. Local Ollama defaults to `schema`. Anthropic always uses its Messages tool schema. Every method validates returned labels and supporting quotes. Automatic mode can use regex on model failure. It never selects a second inference provider.
- `EMBEDDING_DIMENSIONS` is the **expected native output width**, from 1 to 16000, default 384. It validates the vector the provider sends. Changing it does not resize a model's output. Search compares vectors with the same embedding configuration. The default Ollama endpoint and 384-dimensional indexes retain their existing identity.

## Add an integration

For an OpenAI-compatible service, set the provider to `compatible`, configure its operation URLs, keys and models. To contribute a named preset, add its supported endpoints and credential name to `src/inference.ts`. A native protocol also needs request and response translation in `requestFindings` or `requestEmbedding`. Reuse the shared transport for credentials, deadlines and redirects. Add a mocked round-trip test for each new wire format.

Run `npm test` for offline adapter and PostgreSQL integration tests. To exercise a configured service with synthetic data, run `npm run eval:categories -- --llm` or `npm run eval:search`.
