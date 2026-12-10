import { accountCall } from "./account.js";

export function catalogExplanation(code) {
  if (code === "catalog_http_401" || code === "catalog_http_403")
    return "The provider denied access to its model list (HTTP " + code.slice(-3) + "). Check the API key and its permission to list models.";
  if (code === "catalog_http_404" || code === "catalog_http_405")
    return "The model-list endpoint returned HTTP " + code.slice(-3) + ". Check the selected protocol and base URL.";
  if (code === "catalog_http_429") return "The provider is rate limiting model-list requests (HTTP 429). Wait and try again.";
  if (code === "catalog_dns") return "Semality could not resolve the hostname. Check the name in the base URL.";
  if (code === "catalog_refused") return "The server refused the connection. Check the port and that the inference server is listening.";
  if (code === "catalog_certificate") return "Semality could not verify the server’s TLS certificate. Check the certificate and hostname.";
  if (code === "catalog_timeout")
    return "The provider did not return its model list within 10 seconds. Check that the inference server is reachable from Semality and try again.";
  if (code === "catalog_invalid_response")
    return "The provider returned a model list Semality could not read. Check that the API protocol matches the endpoint.";
  if (code === "inference_destination_changed")
    return "Another administrator changed the provider. Reopen Model selections to load its settings.";
  if (/^catalog_http_\d{3}$/.test(code))
    return "The provider returned HTTP " + code.slice(-3) + " while listing models. Check the provider and refresh.";
  return "Semality could not reach the model list. Check the base URL and the network connection from the Semality server.";
}

export function changedModelSelections(fields, connection) {
  const changes = {};
  for (const name of ["chatModel", "reviewerModel", "embeddingModel", "dimensions"]) {
    if (!fields.has(name)) continue;
    const value = name === "dimensions" ? Number(fields.get(name)) : fields.get(name);
    if (value !== connection[name]) changes[name] = value;
  }
  return changes;
}

export function hydrateModelSelections(form, connection, onAuthError) {
  const selects = [...form.querySelectorAll("select")];
  const status = form.querySelector("[data-catalog-status]");
  const refresh = form.querySelector("[data-refresh-models]");
  let models = null, problem = "";

  function updateSaveButton() {
    const changes = changedModelSelections(new FormData(form), connection);
    form.elements.saveModels.disabled = Object.keys(changes).length === 0;
  }
  function availability(id, unsupported) {
    if (!id) return "";
    if (unsupported) return "Unavailable";
    if (problem) return "Unverified";
    return models && !models.has(id) ? "Unavailable" : "";
  }
  function showIssue(select) {
    const notice = form.querySelector("#" + select.name + "-issue");
    const embedding = select.name === "embeddingModel";
    const unsupported = embedding && connection.protocol === "anthropic";
    const state = availability(select.value, unsupported);
    const missing = state === "Unavailable";
    notice.hidden = !missing;
    const details = notice.querySelector("details");
    if (missing) {
      notice.querySelector("strong").textContent = unsupported
        ? "This provider does not support embedding models."
        : "This model is no longer available from this provider.";
      details.querySelector("p").textContent = unsupported
        ? "Anthropic Messages does not provide embeddings. Clear this selection or use an OpenAI-compatible embedding provider."
        : "The provider’s model list does not include “" + select.value + "” with the saved credentials. Enable it on the provider and refresh, or select a replacement.";
    } else {
      details.open = false;
    }
    const descriptions = [select.name + "-help"];
    if (missing) descriptions.push(select.name + "-notice");
    if (state === "Unverified") descriptions.push(status.id);
    select.setAttribute("aria-describedby", descriptions.join(" "));
    if (embedding && form.elements.dimensions) {
      form.elements.dimensions.disabled = !select.value;
      form.elements.dimensions.closest("label").hidden = !select.value;
    }
  }
  function populate(select) {
    const value = select.value, saved = connection[select.name];
    const unsupported = connection.protocol === "anthropic" && select.name === "embeddingModel";
    const choices = unsupported ? [] : models ?? [];
    select.replaceChildren(select.options[0]);
    for (const id of new Set([saved, value, ...choices].filter(Boolean))) {
      const note = availability(id, unsupported);
      select.add(new Option(note ? id + " — " + note : id, id));
    }
    select.value = value;
    showIssue(select);
  }
  async function discover() {
    refresh.disabled = true;
    status.textContent = "Loading models…";
    try {
      const catalog = await accountCall("/api/admin/inference/models");
      if (!form.isConnected) return;
      if (connection.baseUrl !== catalog.baseUrl || connection.protocol !== catalog.protocol)
        throw Object.assign(new Error(), { code: "inference_destination_changed" });
      models = new Set(catalog.models);
      problem = "";
    } catch (err) {
      if (!form.isConnected) return;
      if (err.status === 401 || err.status === 403) return onAuthError(err);
      models = null;
      problem = catalogExplanation(err.code);
    }
    status.classList.toggle("catalog-problem", !!problem);
    refresh.disabled = false;
    status.textContent = problem || (models?.size ? models.size + (models.size === 1 ? " model available" : " models available") : "The provider returned an empty model list.");
    for (const select of selects) populate(select);
  }
  for (const select of selects) {
    showIssue(select);
    select.onchange = () => {
      showIssue(select);
      updateSaveButton();
    };
  }
  if (form.elements.dimensions) form.elements.dimensions.oninput = updateSaveButton;
  updateSaveButton();
  refresh.onclick = discover;
  void discover();
}
