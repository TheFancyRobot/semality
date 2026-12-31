import { cachedCard, saveCard, expireOldCards } from "./queue-cache.js";
import { originalURL } from "./original.js";
import { el, icon, button, empty, setText, setAttribute } from "./dom.js";
import { createQueueList } from "./queue-list.js";
import { activeRequest, conversationReviewState, conversationKey, messageSections } from "./conversation.js";
import { emailTypes, attentionLabels } from "./email-types.js";
import { priorities, actions } from "./training-labels.js";
import { pasteRecoveryPhrase } from "./phrase-input.js";
import {
  kinds,
  modelReviewVersion,
  priority,
  reviewWindow,
  starterDraft,
} from "./triage.js";

export function mountReview(root, connectionName) {
  const lifetime = new AbortController();
  root.addEventListener("paste", pasteRecoveryPhrase, { signal: lifetime.signal });
  const embedded = root !== document || document.body.classList.contains("embedded-review");
  const active = () => root === document || !root.host.closest("[hidden]");
  const signalFor = (signal) => signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;

  let passkeys;
  let vaultProfile = null;
  let unlockedVault = null;
  let keyring;
  let followUps;
  let loadedScope;
  void expireOldCards().catch(() => {});
  let storedFollowUps = new Map();
  let training = null;
  let workspace = false;
  let summariesAvailable = false;
  let selectedPreview;
  let selectedReceipt;
  let conversation;
  let queue = conversationReviewState([], new Map());
  let threadRequests = new Map();
  const waitingForThread = "Assessing this conversation in the background.";
  const threadStatus = new Map();
  const threadSnapshots = new Map();

  function applyThreadRequests(item) {
    item = item.base ?? item;
    if (item.humanLabeled || ui.notes.get(item.key)?.correction) return item;
    if (threadStatus.get(conversationKey(item.ref)) === waitingForThread)
      return {...item,base:item,kind:"pending",headline:"",deadline:"",applicability:"",label:"Awaiting thread review",assessmentPending:false};
    if (!threadRequests.has(item.key)) return item;
    const asks = threadRequests.get(item.key);
    const first = asks.find(r => activeRequest(r.kind)) ?? asks.find(r => r.kind === "uncertain") ?? asks[0];
    return {...item, base:item, asks, kind:first?.kind ?? "information", label:first ? kinds[first.kind].label : "Conversation context",
      headline:first?.headline ?? "", applicability:first?.condition ?? "", passage:first?.passage ?? item.passage,
      field:first?.field ?? item.field, deadline:first && first.kind === item.kind ? item.deadline : "",
      assessmentPending:false, hint:first?.kind === "uncertain" ? "The conversation leaves this request unclear." : ""};
  }
  function clearConversation() {
    conversation?.controller.abort();
    conversation = null;
  }
  function currentItem(key = ui.selected) {
    return ui.items.get(key) ?? conversation?.extra.get(key);
  }
  function readerContentChanged(before, after) {
    if (before === after) return false;
    if (before.ref.cacheKey !== after.ref.cacheKey) return true;
    const fields = ["version","kind","label","headline","field","passage","applicability","deadline",
      "hint","assessmentPending","subject","original","emailType","humanLabeled","marketing"];
    if (fields.some(field => before[field] !== after[field])) return true;
    if (before.asks === after.asks) return false;
    if (before.asks?.length !== after.asks?.length) return true;
    return after.asks.some((ask, i) => ["messageId","kind","headline","field","passage","condition"]
      .some(field => ask[field] !== before.asks[i][field]));
  }
  const readLabels = {read:"Read", unread:"Unread", unknown:"Read state unknown"};
  function quoteDisclosure() {
    const details = el("details", "quoted-history");
    details.append(el("summary", "", "Quoted text from earlier email"));
    return details;
  }
  function containsQuote(node) {
    return typeof node !== "string" && (node.quoted || node.children.some(containsQuote));
  }
  function clearMessageContext() {
    if ($("details").querySelector(".review-labels")) $("details").close();
    clearConversation();
    selectedPreview?.controller.abort();
    selectedPreview = selectedReceipt = null;
  }
  async function workspaceAction(action, ref, signal) {
    const response = await fetch("/api/workspace/actions", {
      method:"POST", credentials:"same-origin", redirect:"error", cache:"no-store", signal:signalFor(signal),
      headers:{"content-type":"application/json","x-semality-workspace":"1"},
      body:JSON.stringify({action, accountId:ref.accountId, messageId:ref.messageId}),
    });
    if (!response.ok) {
      const problem = await response.json().catch(() => ({}));
      if (ui.managed && response.status === 401) signedOut();
      throw new RequestError(response.status, problem.code);
    }
    return response.json();
  }
  function originalPreview(item) {
    if (selectedPreview?.key !== item.key || selectedPreview.version !== item.version) {
      selectedPreview?.controller.abort();
      const controller = new AbortController();
      selectedPreview = {key:item.key, version:item.version, controller, value:workspaceAction("message.preview",item.ref,controller.signal)};
    }
    return selectedPreview.value;
  }
  function renderMailNode(node) {
    if (typeof node === "string") return document.createTextNode(node);
    const element = document.createElement(node.tag);
    for (const [property,value] of Object.entries(node.style ?? {})) element.style.setProperty(property,value);
    if (node.colSpan) element.colSpan = node.colSpan;
    element.append(...node.children.map(renderMailNode));
    if (!node.quoted) return element;
    const details = quoteDisclosure();
    details.append(element);
    return details;
  }
  function mailPreview(item, subject, sender, actions) {
    const section = el("section","mail-preview");
    section.setAttribute("aria-label","Original message preview");
    const body = el("div","mail-render");
    const heading = el("h3","section-label","Message preview");
    section.append(heading, body);
    body.textContent = "Loading original message…";
    function showSavedPassage(reason) {
      heading.textContent = "Saved passage";
      body.replaceChildren(el("p","saved-passage",item.passage || "No saved passage."),
        el("p","hint",reason));
    }
    originalPreview(item).then(preview => {
      if (!section.isConnected || ui.selected !== item.key) return;
      subject.textContent = preview.subject || "(No subject)";
      sender.textContent = "From " + (preview.sender || "unknown sender");
      if (actions && preview.original) {
        const provider = ui.accounts.find(a => a.accountId === item.ref.accountId)?.provider;
        const url = originalURL(provider, preview.original);
        if (url) {
          const existing = actions.querySelector(".open-original");
          const link = existing ?? el("a","button outline open-original","Open original");
          link.href = url; link.target = "_blank"; link.rel = "noopener noreferrer";
          if (!existing) {
            labelMailbox(link, item.ref.accountId);
            link.append(icon("external-link",true));
            actions.prepend(link);
          }
        }
      }
      const sections = messageSections(preview.text || "");
      if (!sections) return showSavedPassage("This message is too complex to preview here. Open the original in your mailbox.");
      body.replaceChildren();
      if (preview.formatted?.length && (preview.formatted.some(containsQuote) || !sections.some(s => s.quoted))) {
        const host = el("div","mail-document");
        const root = host.attachShadow({mode:"open"});
        const sheet = new CSSStyleSheet();
        sheet.replaceSync(":host{display:block;color:#222;background:white;font:15px/1.5 Arial,sans-serif;overflow:auto;overflow-wrap:anywhere}table{border-collapse:collapse;max-width:100%}td,th{vertical-align:top}pre{white-space:pre-wrap}h1,h2,h3{line-height:1.2}blockquote{margin-inline:1em}");
        root.adoptedStyleSheets = [sheet];
        root.append(...preview.formatted.map(renderMailNode));
        body.append(host);
      } else if (sections.length) {
        for (const section of sections) {
          const text = el("div", "full-body", section.text);
          if (section.quoted) {
            const quote = quoteDisclosure();
            quote.append(text);
            body.append(quote);
          } else body.append(text);
        }
      } else body.append(el("p", "", "This message has no readable body."));
    }).catch(error => {
      if (!section.isConnected || ui.selected !== item.key) return;
      sender.textContent = "Sender unavailable";
      const reason = error.status === 401 ? "Sign in to the dashboard to load the original." :
        error.code === "reauthorize" ? "Reconnect this mailbox in Integrations to load the original." :
        error.code === "not_found" ? "The original is unavailable in the connected folders." :
        error.code === "rate_limited" ? "The provider is receiving too many requests. Try again shortly." :
        "The original is temporarily unavailable.";
      showSavedPassage(reason);
      body.append(button("Retry preview",null,"link-button",() => {
        selectedPreview = null;
        section.replaceWith(mailPreview(item,subject,sender,actions));
      }));
    });
    return section;
  }
  function trainingAction(item) {
    const section = el("section", "training-action");
    section.setAttribute("aria-label", "Training");
    const setting = training;
    const key = item.key + "/" + setting.policy;
    // Keep the selected message when later queue pages change the default.
    const pinMessage = () => { ui.pinned = true; };
    section.addEventListener("pointerdown", pinMessage);
    section.addEventListener("focusin", pinMessage);
    if (selectedReceipt?.key !== key) selectedReceipt = {key, value:workspaceAction("training.receipt",item.ref)};
    section.append(el("span","metadata-note","Checking contribution…"));
    selectedReceipt.value.then(({receipt}) => {
      if (!section.isConnected || ui.selected !== item.key || training?.policy !== setting.policy) return;
      if (receipt) {
        const badge = el("span","contributed","Contributed");
        badge.prepend(icon("check",true));
        section.replaceChildren(badge,
          button("Update labels",null,"link-button",() => verified(item,source => showTrainingExample(item,source,receipt))),
          button("View receipt",null,"link-button",() => showReceipt(receipt)));
      } else section.replaceChildren(button("Label for training",null,"link-button",
        () => verified(item,source => showTrainingExample(item,source))));
    }).catch(() => {
      if (section.isConnected) section.replaceChildren(button("Retry contribution status",null,"link-button",() => {
        selectedReceipt = null; section.replaceWith(trainingAction(item));
      }));
    });
    return section;
  }
  function showReceipt(receipt, {updated = false, alreadySent = false} = {}) {
    const title = alreadySent ? "Example already contributed" : updated ? "Training labels updated" : "Training example sent";
    const description = alreadySent ? "This example was already received. Choose Update labels to edit the saved selections." :
      "Keep this receipt to ask the collector to remove your example.";
    dialog(title, [el("p","",description),el("code","",receipt)]);
    $("close-dialog").focus();
  }
  let unlockAttempt = 0;
  const $ = (id) => root.getElementById(id);
  const date = (value, options) =>
    new Intl.DateTimeFormat(undefined, options).format(new Date(value));
  const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
  const day = value => dayFormat.format(new Date(value));
  const moment = (value) =>
    date(value, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  const keyOf = (ref) => ref.accountId + "/" + ref.messageId;
  const providerName = (p) =>
    ({ gmail: "Gmail", hotmail: "Outlook.com", microsoft365: "Microsoft 365", synthetic: "Sample inbox" })[p] ??
    "Mailbox";

  const views = [
    { id: "attention", label: "Attention" },
    { id: "optional_reply", label: "Optional replies" },
    { id: "uncertain", label: "Uncertain" },
    { id: "all", label: "All mail" },
    { id: "reviewed", label: "Reviewed" },
  ];
  function savedQueueView() {
    const saved = history.state?.reviewQueue;
    return {
      view: views.some(v => v.id === saved?.view) ? saved.view : "attention",
      rowLimit: Number.isSafeInteger(saved?.rowLimit) && saved.rowLimit >= 100 ? saved.rowLimit : 100,
      marketingOnly: saved?.marketingOnly === true,
    };
  }
  let indexedSeed = "";
  let account = null;
  let device;
  let booting;
  const ui = {
    token: "",
    managed: false,
    sample: false,
    sampleAsOf: null,
    scope: "",
    accounts: [],
    coverage: [],
    complete: false,
    range: null,
    items: new Map(),
    notes: new Map(),
    selected: null,
    pinned: false,
    view: "attention",
    rowLimit: 100,
    marketingOnly: false,
    busy: false,
    denied: 0,
    failed: 0,
    seen: 0,
    checked: 0,
    problem: "",
    fullText: null,
    loading: null,
    interaction: 0,
  };
  let toastTimer;
  let pendingImportTimer;
  let expiryTimer, nextExpiry = Infinity;
  function checkExpiry() {
    clearTimeout(expiryTimer);
    nextExpiry = Infinity;
    let expired = false;
    const now = Date.now();
    for (const [id, note] of ui.notes) {
      if (note.expires <= now) {
        ui.notes.delete(id);
        expired = true;
      } else if (note.expires < nextExpiry) nextExpiry = note.expires;
    }
    if (nextExpiry < Infinity) expiryTimer = setTimeout(checkExpiry, Math.min(nextExpiry - now, 2_147_483_647));
    if (expired && ui.token) {
      hideMail();
      if (!document.hidden && active()) void loadReview();
    }
  }
  let threadController;
  function clearToast() {
    clearTimeout(toastTimer);
    $("toast").hidden = true;
    $("toast-message").textContent = "";
    $("toast-undo").onclick = null;
    $("toast-undo").hidden = true;
  }
  function scheduleToastDismissal() {
    clearTimeout(toastTimer);
    if (!$("toast").hidden && !$("toast").matches(":hover, :focus-within"))
      toastTimer = setTimeout(clearToast, $("toast-undo").hidden ? 3500 : 10000);
  }
  function toast(message, undo) {
    const action = $("toast-undo");
    action.hidden = !undo;
    action.onclick = undo
      ? () => {
          clearToast();
          undo();
        }
      : null;
    $("toast").hidden = false;
    $("toast-message").textContent = message;
    scheduleToastDismissal();
  }
  class RequestError extends Error {
    constructor(status, code) {
      super("Gateway request failed");
      this.status = status;
      this.code = code;
    }
  }
  // Managed accounts never receive a bearer: requests ride the same-origin session
  // cookie, and the dashboard injects the stored credential server-side. Standalone
  // and sample mode keep the scoped bearer with credentials omitted.
  const MANAGED = "session";
  async function api(path, token, signal, body, cache = false) {
    const scoped = token !== MANAGED;
    const headers = scoped
      ? { authorization: "Bearer " + token }
      : { "x-semality-workspace": "1" };
    if (cache) headers["x-semality-queue-cache"] = "1";
    if (body) headers["content-type"] = "application/json";
    const response = await fetch(path, {
      method: body ? "POST" : "GET",
      headers,
      signal: signalFor(signal),
      cache: "no-store",
      // Managed accounts ride the same-origin session cookie; the dashboard
      // injects the stored credential server-side.
      credentials: scoped ? "omit" : "same-origin",
      redirect: "error",
      body: body && JSON.stringify(body),
    });
    if (!response.ok) throw new RequestError(response.status, (await response.json().catch(() => ({}))).code);
    return response.json();
  }
  // Bound individual startup requests, never the time to read a full mailbox.
  function startupRequest(path, token, body) {
    return api(path, token, AbortSignal.timeout(30_000), body);
  }
  async function sourceFor(ref, token, signal, cache = false) {
    if (ref.encryptedReview) {
      if (!unlockedVault) throw new RequestError(403);
      const vault = unlockedVault;
      const box = await api(
        "/v1/review/items/" +
          encodeURIComponent(ref.accountId) +
          "/" +
          encodeURIComponent(ref.messageId),
        token,
        signal, undefined, cache,
      );
      const source = await keyring.openReview(vault, ref, box.envelope, box.labelEnvelope);
      if (box.retentionDeadline) source.retentionDeadline = box.retentionDeadline;
      if (cache && ref.cacheKey && box.cacheKey === ref.cacheKey && !signal?.aborted)
        await saveCard(ref, vault, source, box).catch(() => {});
      return source;
    }
    const path =
      "/v1/accounts/" +
      encodeURIComponent(ref.accountId) +
      "/messages/" +
      encodeURIComponent(ref.messageId) +
      "?projection=redacted";
    const source = await api(path, token, signal);
    if (
      source.provenance?.projection !== "redacted" ||
      !source.sourceVersion ||
      source.accountId !== ref.accountId ||
      source.messageId !== ref.messageId
    )
      throw new RequestError(404);
    return source;
  }
  function applicability(review) {
    const condition = review.condition || "";
    if (!review.optionalGoal || (review.kind === "optional_reply" && condition)) return condition;
    const goal = review.optionalGoal.replace(/^to /i, "").replace(/[.!?]+$/, "");
    const prerequisite = /^(?:only )?if (.+?)[.!]?$/i.exec(condition);
    if (prerequisite) return "Only if " + prerequisite[1] + " and you want to " + goal + ".";
    return ["Only if you want to " + goal + ".", condition].filter(Boolean).join(" ");
  }
  function trackSource(ref, source) {
    const expires = source.retentionDeadline ? Date.parse(source.retentionDeadline) : Infinity;
    if (!(expires > Date.now())) throw new RequestError(404);
    const key = keyOf(ref);
    let note = ui.notes.get(key);
    if (note?.version !== source.sourceVersion) {
      ui.notes.delete(key);
      note = undefined;
    }
    if (!note) {
      note = { version: source.sourceVersion, ref };
      ui.notes.set(key, note);
    }
    note.ref = ref;
    note.expires = expires;
    if (expires < nextExpiry) checkExpiry();
    return note;
  }
  function accept(ref, source, destination = ui.items) {
    const note = trackSource(ref, source);
    const key = keyOf(ref);
    const analysis = queueAssessment(source);
    note.status = storedFollowUps.get(key)?.status || "";
    const labels = source.humanLabels;
    const categories = (source.categories ?? []).filter(value => Object.hasOwn(emailTypes,value));
    const suggestedMarketing = Boolean(analysis.promotion || source.providerPromotion || categories.includes("promotion"));
    const assigned = note.topic ?? labels?.emailType;
    const marketing = assigned ? assigned === "promotion" : suggestedMarketing;
    const transaction = categories.find(type => ["payment","bill","invoice","refund","order","shipping","subscription","appointment","security"].includes(type));
    const emailType = labels?.emailType ?? (analysis.primaryPromotion ? "promotion" : transaction) ??
      (suggestedMarketing ? "promotion" : categories[0] ?? "");
    const chosenKind = labels?.label === "attention" ? (activeRequest(analysis.kind) ? analysis.kind : "action") : labels?.label;
    const kind = note.correction ?? chosenKind ?? (analysis.assessmentPending && !ref.encryptedReview ? "pending" : analysis.kind);
    let original = null;
    if (ref.encryptedReview) {
      original =
        ui.sample
          ? "/review/sample-original/" + encodeURIComponent(ref.messageId)
          : originalURL(source.provider, source.original);
    }
    const item = {
      ...analysis,
      applicability: applicability(analysis),
      marketing, emailType, humanLabeled:!!labels,
      original,
      kind,
      label: kind === "information" && marketing ? "Marketing" : kinds[kind].label,
      deadline: activeRequest(kind) ? analysis.deadline : "",
      ...(note.correction === "uncertain" && {
        headline: "", applicability: "", hint: "You marked this as uncertain. Check the source before acting.",
      }),
      subject: source.subject.trim() || "(No subject)",
      ref,
      key,
      version: source.sourceVersion,
    };
    const effective = applyThreadRequests(item);
    note.carry = activeRequest(effective.kind) && !note.status;
    destination.set(key, effective);
    return effective;
  }
  function accountName(accountId) {
    const a = ui.accounts.find((a) => a.accountId === accountId);
    if (!a) return "Mailbox";
    const label = connectionName?.(accountId);
    if (label) return label;
    const name = providerName(a.provider);
    const same = ui.accounts.filter((b) => b.provider === a.provider);
    return same.length > 1 ? name + " " + (same.indexOf(a) + 1) : name;
  }
  function labelMailbox(node, id) {
    node.dataset.mailbox = id;
    if (node.tagName === "A")
      node.title = ui.sample
        ? "Open this fictional email in the sample mailbox (new tab)"
        : "Open the email in " + accountName(id) + " (new tab)";
    else setText(node, accountName(id));
    return node;
  }
  function refreshMailboxNames() {
    updateScope();
    for (const node of root.querySelectorAll("[data-mailbox]")) labelMailbox(node, node.dataset.mailbox);
  }
  function queueAssessment(source) {
    const saved = source.review;
    if (saved?.version >= modelReviewVersion) {
      if (saved.clipped && !saved.inputLimit && saved.hint === "The message could not fit the model’s input window.")
        return { ...saved, hint: "This saved review does not record which size limit was reached." };
      return saved;
    }
    return { kind: "uncertain", field: "Subject", passage: source.subject, deadline: "", assessmentPending: true,
      hint: "This item is awaiting model assessment." };
  }
  function inView(item, view = ui.view) {
    const reviewed = !!ui.notes.get(item.key)?.status;
    if (view === "all") return !ui.marketingOnly || item.marketing;
    return view === "reviewed"
      ? reviewed
      : !reviewed && queue.routes.get(conversationKey(item.ref)) === view && (view === "attention" ? queue.requestCounts.has(item.key) : item.kind === view);
  }
  function group(item) {
    const status = ui.notes.get(item.key)?.status;
    if (status) return status === "done" ? "Completed" : "Dismissed";
    if (item.deadline) return "Time-sensitive";
    if (activeRequest(item.kind)) return "Open requests";
    if (item.kind === "optional_reply") return "Reply if interested";
    if (item.kind === "pending") return item.label;
    return item.kind === "information"
      ? kinds.information.label
      : "Needs a closer look";
  }
  function sorted() {
    return [...ui.items.values()]
      .filter((i) => inView(i))
      .sort((a, b) => {
        const aReviewed = !!ui.notes.get(a.key)?.status,
          bReviewed = !!ui.notes.get(b.key)?.status;
        if (aReviewed !== bReviewed) return aReviewed ? 1 : -1;
        if (aReviewed) {
          const order = group(a).localeCompare(group(b));
          if (order) return order;
        }
        return (
          priority(a) - priority(b) ||
          b.ref.receivedAt.localeCompare(a.ref.receivedAt) ||
          a.key.localeCompare(b.key)
        );
      });
  }
  function updateScope() {
    const select = $("scope");
    const choices = [["", "All mailboxes"], ...ui.accounts.map(a => [a.accountId, accountName(a.accountId)])];
    if (ui.scope && !ui.accounts.some((a) => a.accountId === ui.scope))
      choices.push([ui.scope, "Unavailable mailbox"]);
    if (choices.length !== select.length || choices.some(([value, text], i) =>
      select.options[i].value !== value || select.options[i].text !== text))
      select.replaceChildren(...choices.map(([value, text]) => new Option(text, value)));
    if (select.value !== ui.scope) select.value = ui.scope;
  }
  function coverageComplete() {
    return (
      ui.complete &&
      !ui.busy &&
      !ui.problem &&
      !ui.denied &&
      !ui.failed &&
      ![...ui.items.values()].some((i) => i.clipped || i.assessmentPending)
    );
  }
  function reviewLimitNotice() {
    const limited = [...ui.items.values()].filter(item => item.clipped);
    const source = limited.filter(item => item.inputLimit === "source").length;
    const provider = limited.filter(item => item.inputLimit === "provider").length;
    const older = limited.length - source - provider;
    const messages = n => n + (n === 1 ? " message" : " messages");
    return [
      source && ("Semality reached its text or HTML processing limit for " + messages(source) + "."),
      provider && ("The inference provider rejected the request size for " + messages(provider) + "."),
      older && (older + (older === 1 ? " older review has" : " older reviews have") + " limited detail. The exact cause wasn’t recorded."),
    ].filter(Boolean).join(" ");
  }
  function paintHeader() {
    setText($("today"), date(ui.sampleAsOf ?? new Date(), {
      weekday: "long",
      month: "long",
      day: "numeric",
    }));
    const summary = $("summary");
    const showingMail = !$("workbench").hidden;
    const loading = ui.busy || (!showingMail && $("login").hidden && $("vault").hidden);
    summary.toggleAttribute("data-loading", loading);
    if (loading) {
      const progress = ui.busy && ui.checked && ui.checked < ui.seen
        ? "Checking messages · " + ui.checked + " of " + ui.seen
        : "Loading action items…";
      setText(summary, progress);
    } else if (!showingMail)
      setText(summary, "Find requests and follow-ups from the last seven days of mail.");
    else if (ui.problem && !ui.items.size)
      setText(summary, "Your review is incomplete.");
    else if (!ui.seen && !ui.items.size && !coverageComplete())
      setText(summary, "Waiting for enough mailbox coverage to assess this window.");
    else {
      const requests = queue.total;
      const uncertain = [...queue.routes.values()].filter(view => view === "uncertain").length;
      if (!summary.firstElementChild)
        summary.replaceChildren(el("strong"), document.createTextNode(""));
      setText(summary.firstElementChild, requests + " open " + (requests === 1 ? "request" : "requests"));
      setText(summary.lastChild, uncertain
        ? " and " + uncertain + " to review in your selected mail." : " in your selected mail.");
    }
    if (!showingMail) return;
    if (ui.range) setText($("window-label"), day(ui.range.start) + " – " + day(ui.range.end));
    const closed = coverageComplete();
    const status = $("coverage-status");
    if (!status.firstElementChild) status.append(el("i", "signal"), document.createTextNode(""));
    status.firstElementChild.classList.toggle("partial", !closed);
    setText(status.lastChild, ui.busy ? "Checking coverage" : closed ? "Window covered" : "Partial coverage");
  }
  $("marketing-filter").addEventListener("click", () => {
    ui.marketingOnly = !ui.marketingOnly;
    pickView("all");
  });
  function rememberQueueView() {
    const {view, marketingOnly, rowLimit} = ui;
    try {
      history.replaceState({...history.state, reviewQueue: {view, marketingOnly, rowLimit}}, "");
    } catch {
      // Browsers may rate-limit history writes. The current view still works.
    }
  }
  function pickView(view) {
    ui.view = view;
    ui.rowLimit = 100;
    rememberQueueView();
    ui.selected = null;
    ui.pinned = false;
    ui.fullText = null;
    ui.interaction++;
    $("workbench").classList.remove("reading");
    paintQueue();
    chooseDefault();
  }
  const queueList = createQueueList($("rows"), day, key => {
    const item = ui.items.get(key);
    if (item) openItem(item);
  }, nextKey => {
    ui.rowLimit += 100;
    rememberQueueView();
    paintQueue();
    $("rows").querySelector('[data-key="' + CSS.escape(nextKey) + '"]')?.focus();
  });
  function paintQueue() {
    queue = conversationReviewState(ui.items.values(),ui.notes);
    paintHeader();
    const filter = $("marketing-filter");
    filter.toggleAttribute("hidden", ui.view !== "all");
    setAttribute(filter, "aria-pressed", String(ui.marketingOnly));
    const byThread = new Map();
    for (const item of sorted()) {
      const thread = conversationKey(item.ref);
      const row = byThread.get(thread);
      const requests = queue.requestCounts.get(item.key) ?? 0;
      if (row) row.requests += requests;
      else byThread.set(thread, {item, requests});
    }
    const counts = new Map();
    for (const item of ui.items.values()) {
      const thread = conversationKey(item.ref);
      counts.set(thread, (counts.get(thread) ?? 0) + 1);
    }
    const rows = [...byThread.values()], controls = $("views");
    for (const v of views) {
      let b = controls.querySelector('[data-view="' + v.id + '"]');
      if (!b) {
        b = button(el("span", "tab-label", v.label), null, "tab", () => pickView(v.id));
        b.dataset.view = v.id;
        b.append(el("span", "tab-count"));
        controls.append(b);
      }
      setAttribute(b, "aria-pressed", String(ui.view === v.id));
      let count = "";
      if (!ui.busy) {
        if (v.id === "attention") count = queue.total;
        else if (v.id === "all") count = ui.items.size;
        else if (v.id === "reviewed") count = [...ui.items.values()].filter(i => inView(i,v.id)).length;
        else count = [...queue.routes.values()].filter(view => view === v.id).length;
      }
      setText(b.lastChild, String(count));
    }
    $("rows").toggleAttribute("hidden", ui.busy && !rows.length);
    setAttribute($("rows"), "aria-busy", String(ui.busy));
    const visible = rows.slice(0, ui.rowLimit).map(({item, requests}) => {
      const thread = conversationKey(item.ref);
      const count = counts.get(thread);
      const open = ui.view === "attention" && requests > 0
        ? " · " + requests + (requests === 1 ? " open request" : " open requests") : "";
      return {item, thread, group:group(item), members:count > 1 ? count + " messages" + open : ""};
    });
    let emptyState;
    if (!rows.length && !ui.busy) {
      let title, description;
      if (ui.view === "reviewed") {
        title = "No reviewed items";
        description = "Completed and dismissed items in this review window appear here.";
      } else if (!coverageComplete()) {
        title = "Review incomplete";
        description =
          "Open coverage to see which mailboxes and sources have been checked.";
      } else if (ui.view === "optional_reply") {
        title = "No optional replies";
        description = "Invitations you can reply to if interested appear here.";
      } else if (ui.view === "uncertain") {
        title = "No uncertain items";
        description = "Messages whose next step is unclear appear here.";
      } else if (ui.view === "all") {
        title = ui.marketingOnly ? "No marketing emails in this window" : "No mail in this window";
        description = ui.marketingOnly ? "Clear the Marketing filter to see other messages." : "There are no eligible messages in the selected mailboxes.";
      } else {
        title = "No requests surfaced";
        description =
          "The available messages in this window have been assessed. You can also check All mail.";
      }
      emptyState = [title, description];
    }
    queueList.render(visible, rows[ui.rowLimit]?.item.key, emptyState, selectedThread());
    paintProgress();
  }
  function paintProgress() {
    const notice = $("progress");
    let message = ui.problem;
    if (!message && (ui.denied || ui.failed))
      message = "Some sources could not be reviewed.";
    if (!message) {
      const pending = [...ui.items.values()].filter(i => i.kind === "pending").length;
      if (pending) message = pending + (pending === 1 ? " message is" : " messages are") + " awaiting background classification.";
    }
    if (!message) message = reviewLimitNotice();
    if (!message && [...ui.items.values()].some((i) => i.assessmentPending))
      message = "Messages awaiting model assessment appear in Uncertain.";
    notice.toggleAttribute("hidden", !message);
    if (!message) {
      if (notice.firstChild) notice.replaceChildren();
      return;
    }
    if (!notice.firstChild) notice.append(document.createTextNode(""));
    setText(notice.firstChild, message + " ");
    const retry = notice.querySelector("button");
    if ((ui.problem || ui.failed) && !retry)
      notice.append(button("Retry", null, "", () => loadReview()));
    else if (!ui.problem && !ui.failed) retry?.remove();
  }
  function selectedThread() {
    const item = currentItem();
    return item && conversationKey(item.ref);
  }
  function chooseDefault() {
    const items = sorted();
    const first = items[0];
    if (
      ui.selected &&
      currentItem() &&
      (inView(currentItem()) || (ui.pinned && items.some(i => conversationKey(i.ref) === selectedThread()))) &&
      (ui.pinned || ui.selected === first?.key)
    )
      return;
    ui.selected = first?.key ?? null;
    ui.fullText = null;
    if (!first) $("workbench").classList.remove("reading");
    if (first) openItem(first, false);
    else {
      queueList.select(null);
      paintReader();
    }
  }
  function paintDisposition(item, top, actions) {
    const disposition = ui.notes.get(item.key)?.status || "";
    if (actions.dataset.status === disposition) return;
    actions.dataset.status = disposition;
    top.querySelector(".metadata-note, #toggle-attention")?.remove();
    actions.replaceChildren();
    const status =
      disposition === "done"
        ? "Completed"
        : disposition === "dismissed"
          ? "Dismissed"
          : "";
    if (status) {
      top.append(el("span", "metadata-note", status));
    } else {
      const toggle = button(
        activeRequest(item.kind) ? "Remove from Attention" : "Add to Attention",
        "list-filter",
        "link-button",
        () => toggleAttention(item),
      );
      toggle.id = "toggle-attention";
      top.append(toggle);
    }
    if (disposition)
      actions.append(
        button("Reopen", "undo-2", "button outline", () => decide(item, "")),
      );
    else {
      actions.append(
        button("Mark done", "check", "button outline", () =>
          decide(item, "done"),
        ),
        button("Dismiss", "archive", "button subtle", () =>
          decide(item, "dismissed"),
        ),
      );
    }
  }
  function paintReader() {
    const pane = $("reader"),
      item = currentItem();
    if (!item) {
      if (ui.busy) {
        if (pane.firstChild) pane.replaceChildren();
      } else if (!pane.querySelector(".reader-placeholder")) {
        const placeholder = empty("Message detail", "Select a message to check its source and prepare a reply.", "book-open");
        placeholder.classList.add("reader-placeholder");
        pane.replaceChildren(placeholder);
      }
      return;
    }
    pane.replaceChildren();
    const note = ui.notes.get(item.key);
    const back = button(
      "Back to messages",
      "arrow-left",
      "link-button mobile-back",
      () => {
        $("workbench").classList.remove("reading");
        $("rows").querySelector('[aria-current="true"]')?.focus();
      },
    );
    const top = el("div", "reader-top"),
      tag = el("span", "tag");
    tag.dataset.kind = item.kind;
    tag.append(
      icon(kinds[item.kind].icon),
      document.createTextNode(item.marketing && item.kind !== "information" ? "Marketing · " + item.label : item.label),
    );
    top.append(tag);
    const meta = el("div", "reader-meta"),
      received = el("time", "", moment(item.ref.receivedAt));
    received.dateTime = item.ref.receivedAt;
    meta.append(
      labelMailbox(el("span"), item.ref.accountId),
      received,
      el("span", "read-state", readLabels[item.ref.readState]),
    );
    const messageActions = el("div", "message-actions");
    if (item.original) {
      const original = el("a", "button outline open-original", "Open original");
      original.href = item.original;
      original.target = "_blank";
      original.rel = "noopener noreferrer";
      labelMailbox(original, item.ref.accountId);
      original.append(icon("external-link", true));
      messageActions.append(original);
    }
    const evidence = el("section", "source-section");
    const label = el("h3", "section-label");
    label.append(
      icon("quote"),
      document.createTextNode(
        item.field === "Subject" ? "Source subject" : "Source passage",
      ),
    );
    if (!item.ref.encryptedReview) {
      const full = button(
        workspace ? (ui.fullText !== null ? "Hide saved text" : "Saved text") : (ui.fullText !== null ? "Hide message" : "Full message"),
        null,
        "button outline",
        async () => {
          if (ui.fullText !== null) {
            ui.fullText = null;
            paintReader();
            return;
          }
          await verified(item, (source) => {
            ui.fullText = source.body;
            paintReader();
          });
        },
      );
      full.setAttribute("aria-expanded", String(ui.fullText !== null));
      messageActions.append(full);
    }
    if (summariesAvailable) messageActions.append(button("Summarize message", null, "button outline",
      () => openSummary(item, "message")));
    const edit = button("Edit labels", null, "button outline", () => editLabels(item));
    edit.id = "edit-labels";
    edit.setAttribute("aria-haspopup", "dialog");
    messageActions.append(edit);
    const provider = ui.accounts.find(a => a.accountId === item.ref.accountId)?.provider;
    let contribution;
    if (training?.consent && ui.token && (provider === "hotmail" || (training.personal && provider === "gmail")))
      contribution = trainingAction(item);
    evidence.append(
      label,
      el(
        "blockquote",
        "evidence",
        item.passage || "No readable passage in this message.",
      ),
    );
    if (item.asks?.length) {
      label.lastChild.textContent = "Request in this message";
      for (const ask of item.asks.filter(r => r.passage !== item.passage || r.headline !== item.headline)) {
        evidence.append(el("h3","section-label",ask.headline),el("blockquote","evidence",ask.passage));
        if (ask.condition) evidence.append(el("p","hint",ask.condition));
      }
    }
    if (item.deadline && !item.headline)
      evidence.append(el("p", "hint", "Timing in source · " + item.deadline));
    else if (item.kind === "uncertain")
      evidence.append(el("p", "hint", item.hint));
    const topic = emailTypes[note.topic || item.emailType];
    if (note.topic || note.correction)
      evidence.append(el("p", "metadata-note", ["Edited in this tab", topic].filter(Boolean).join(" · ")));
    else if (topic)
      evidence.append(el("p", "metadata-note", (item.humanLabeled ? "Labeled by you · " : "Suggested topic · ") + topic));
    if (ui.fullText !== null)
      evidence.append(
        el("div", "full-body", ui.fullText || "The source has no body text."),
      );
    const draftBox = el("section", "draft"),
      draftHead = el("div", "draft-heading"),
      draftTitle = el("label", "section-label");
    draftTitle.htmlFor = "reply-draft";
    draftTitle.append(
      icon("notebook-pen"),
      document.createTextNode("Reply draft"),
    );
    draftHead.append(draftTitle);
    const editor = el("textarea");
    editor.id = "reply-draft";
    editor.setAttribute("aria-describedby", "review-retention");
    editor.spellcheck = true;
    editor.rows = 3;
    editor.value = note.draft ?? starterDraft(item);
    editor.maxLength = 20000;
    editor.addEventListener("focus", () => {
      ui.pinned = true;
    });
    const foot = el("div", "draft-footer");
    const copy = button("Copy reply", "clipboard-copy", "button primary", () =>
      copyReply(item, editor),
    );
    copy.disabled = !editor.value.trim();
    editor.addEventListener("input", () => {
      note.draft = editor.value;
      copy.disabled = !editor.value.trim();
    });
    const retention = el(
      "p",
      "metadata-note",
      "Draft edits stay in this tab. Completed and dismissed items are remembered in this browser.",
    );
    retention.id = "review-retention";
    foot.append(retention, copy);
    draftBox.append(draftHead, editor, foot);
    const actions = el("div", "reader-actions");
    paintDisposition(item, top, actions);
    const hasAsk = (activeRequest(item.kind) || item.kind === "optional_reply") && item.headline;
    const source = el("section", "source-message");
    source.setAttribute("aria-label", "Source message");
    const sourceLabel = el("p", "section-label", "Source message");
    sourceLabel.prepend(icon("mail", true));
    const subject = el(hasAsk ? "h3" : "h2", "source-subject", item.subject);
    const sender = el("p", "mail-sender", "Loading sender…");
    const preview = workspace ? mailPreview(item, subject, sender, messageActions) : null;
    source.append(sourceLabel, subject);
    if (preview) source.append(sender);
    source.append(meta, messageActions);
    if (!item.original && item.ref.encryptedReview) {
      source.append(el("p", "metadata-note source-link-note", "A direct link to this email is unavailable."));
    }
    pane.append(back, top);
    if (hasAsk) {
      pane.append(el("h2", "subject request-title", item.headline));
      const facts = el("dl", "request-facts");
      if (item.applicability) {
        const applies = el("div", "ask-condition");
        applies.append(el("dt", "", "When this applies"), el("dd", "", item.applicability));
        facts.append(applies);
      }
      if (item.deadline) {
        const timing = el("div", "ask-timing");
        timing.append(el("dt", "", "Timing in source"), el("dd", "", item.deadline));
        facts.append(timing);
      }
      if (facts.childElementCount) pane.append(facts);
    }
    pane.append(
      ...(contribution ? [contribution] : []),
      source,
      evidence,
      conversationPanel(item),
      ...(preview ? [preview] : []),
      draftBox,
      actions,
    );
  }
  function replaceChangedSource(ref, source) {
    const key = keyOf(ref);
    const updated = accept(ref, source, ui.items.has(key) ? ui.items : conversation?.extra);
    paintQueue();
    if (ui.selected === key) {
      // Invalidate pending actions and edits for the previous version.
      ui.interaction++;
      ui.fullText = null;
      if ($("details").querySelector(".review-labels")) $("details").close();
      chooseDefault();
      if (ui.selected === key) paintReader();
      toast("The source changed. Review the updated passage.");
    }
    return updated;
  }
  async function verified(item, work, isTarget = () => ui.selected === item.key) {
    const turn = ++ui.interaction,
      token = ui.token;
    const current = () =>
      turn === ui.interaction &&
      token === ui.token &&
      isTarget() &&
      document.visibilityState !== "hidden";
    try {
      const source = await sourceFor(item.ref, token, ui.loading?.signal);
      if (!current()) return false;
      if (source.sourceVersion !== item.version) {
        replaceChangedSource(item.ref, source);
        return false;
      }
      trackSource(item.ref, source);
      await work(source);
      return true;
    } catch (err) {
      if (!current()) return false;
      if (err.status === 401)
        return signedOut("Your review credential has expired or was revoked.");
      if ([403, 404].includes(err.status)) {
        ui.items.delete(item.key);
        clearMessageContext();
        ui.notes.delete(item.key);
        ui.fullText = null;
        ui.selected = null;
        paintReader();
        toast("The source is unavailable. Refreshing the queue.");
        await loadReview();
      } else {
        ui.failed++;
        paintQueue();
        chooseDefault();
        toast("The source could not be verified.");
      }
      return false;
    }
  }
  async function openItem(item, reveal = true) {
    if (conversation && conversation.key !== conversationKey(item.ref)) clearConversation();
    ui.selected = item.key;
    ui.fullText = null;
    if (reveal) {
      ui.pinned = true;
      $("workbench").classList.add("reading");
    }
    queueList.select(selectedThread());
    const opening = empty(
      "Opening message",
      "Checking current access to the source.",
      "book-open",
    );
    opening.classList.add("opening-message");
    $("reader").replaceChildren(opening);
    await verified(item, () => {
      paintReader();
      if (reveal && (root === document ? matchMedia("(max-width:700px)").matches : root.host.clientWidth <= 700))
        $("reader").focus();
    });
  }
  async function copyReply(item, editor) {
    const text = editor.value;
    if (!text.trim()) return;
    // Start the clipboard write during the click gesture. Its promised contents
    // are released only after the source and grant have been checked again.
    const approved = verified(item, () => {});
    try {
      if (globalThis.ClipboardItem && navigator.clipboard?.write) {
        const contents = approved.then((ok) => {
          if (!ok) throw new Error("Source unavailable");
          return new Blob([text], { type: "text/plain" });
        });
        await navigator.clipboard.write([
          new ClipboardItem({ "text/plain": contents }),
        ]);
      } else if (await approved) await navigator.clipboard.writeText(text);
      else return;
      toast("Reply copied. Your follow-up stays open.");
    } catch {
      if ((await approved) && editor.isConnected) {
        editor.focus();
        editor.select();
        toast("Draft selected. Use your browser’s Copy command.");
      }
    }
  }
  function decide(item, status) {
    const token = ui.token;
    return verified(item, async () => {
      try {
        if (!followUps) throw Error();
        await (await followUps).save(item.ref, status);
      } catch {
        toast("Could not save this decision in this browser. Try again.");
        return;
      }
      if (token !== ui.token) return;
      storedFollowUps.set(item.key, {ref:item.ref,status});
      const note = ui.notes.get(item.key);
      if (!note) return;
      note.status = status;
      note.carry = !status && activeRequest(item.kind);
      if (ui.selected !== item.key) { paintQueue(); return; }
      ui.selected = null;
      ui.fullText = null;
      $("workbench").classList.remove("reading");
      paintQueue();
      chooseDefault();
      toast(
        status === "done"
          ? "Marked done."
          : status === "dismissed"
            ? "Dismissed."
            : "Item reopened.",
      );
    });
  }
  function editLabels(item) {
    const note = ui.notes.get(item.key);
    const form = el("form", "review-labels");
    const field = (label, options, value) => {
      const group = el("label", "training-type", label);
      const select = el("select");
      select.append(new Option("Use original", ""));
      for (const [id, text] of Object.entries(options)) select.append(new Option(text, id));
      select.value = value ?? "";
      group.append(select);
      form.append(group);
      return select;
    };
    const topic = field("Topic", { ...emailTypes, correspondence: "Conversation" }, note.topic);
    const attention = field("Attention", {action: "Needs action", information: "No action needed", uncertain: "Uncertain"}, note.correction);
    const save = el("button", "button primary", "Apply labels");
    save.type = "submit";
    form.append(
      el("p", "hint", "Choose Uncertain if the passage doesn’t support the request or deadline. These edits stay in this tab. Applying them doesn’t share a training example."),
      save,
    );
    form.onsubmit = event => {
      event.preventDefault();
      $("details").close();
      void verified(item, source => {
        note.topic = topic.value || undefined;
        setAttentionCorrection(item, source, attention.value || undefined, "edit-labels");
        toast(note.topic || note.correction ? "Labels updated in this tab." : "Original labels restored.");
      }, () => ui.selected === item.key && ui.notes.get(item.key) === note);
    };
    dialog("Edit labels", [form]);
    topic.focus();
  }
  function setAttentionCorrection(item, source, correction, focusId = "toggle-attention") {
    ui.notes.get(item.key).correction = correction;
    const updated = accept(item.ref, source, ui.items.has(item.key) ? ui.items : conversation?.extra);
    queue = conversationReviewState(ui.items.values(),ui.notes);
    const visible = inView(updated);
    ui.fullText = null;
    ui.selected = visible ? item.key : null;
    ui.pinned = visible;
    paintQueue();
    if (visible) paintReader();
    else {
      $("workbench").classList.remove("reading");
      chooseDefault();
    }
    const queueFocus = $("rows").querySelector('[aria-current="true"]') ??
      $("views").querySelector('[aria-pressed="true"]');
    const focus = visible && $("reader").getClientRects().length
      ? $(focusId)
      : queueFocus;
    focus?.focus({ preventScroll: true });
  }
  function toggleAttention(item) {
    return verified(item, (source) => {
      const note = ui.notes.get(item.key);
      const removing = activeRequest(item.kind);
      const before = note.correction;
      let after = removing ? "information" : "action";
      if (before) {
        delete note.correction;
        const original = accept(item.ref, source, ui.items.has(item.key) ? ui.items : conversation?.extra);
        if (activeRequest(original.kind) !== removing) after = undefined;
      }
      setAttentionCorrection(item, source, after);
      const sameChange = () =>
        ui.notes.get(item.key) === note &&
        currentItem(item.key) &&
        note.correction === after;
      const undo = () => {
        if (!sameChange()) return toast("This item has changed.");
        return verified(item, (current) => {
          setAttentionCorrection(item, current, before);
          toast(removing ? "Restored to Attention." : "Removed from Attention.");
        }, sameChange);
      };
      toast(
        removing ? "Removed from Attention. Find it in All mail." : "Added to Attention.",
        undo,
      );
    });
  }
  // Hydrate saved assessments before displaying each page. Only the background
  // worker calls the models. A late reply can invalidate a result between polls.
  async function loadThreadReviews(refs, token, ctrl, {recheck = false, warm = false, signal = ctrl.signal} = {}) {
    if (!workspace) return;
    const current = () => ctrl === ui.loading && !signal.aborted && ui.token === token;
    const accounts = new Map();
    const changed = new Set();
    for (const ref of refs) {
      const thread = conversationKey(ref);
      if (!ref.threadId || (!ref.hasThreadSiblings && !threadStatus.has(thread))) continue;
      const applied = threadSnapshots.get(thread);
      if (!recheck && applied && (warm || !applied.warm)) continue;
      if (!accounts.has(ref.accountId)) accounts.set(ref.accountId,new Map());
      accounts.get(ref.accountId).set(ref.threadId,ref);
    }
    for (const [accountId,group] of accounts) {
      const ids = [...group.keys()];
      for (let start=0; start<ids.length; start+=100) {
        const threadIds = ids.slice(start,start+100);
        const response = await fetch("/api/workspace/actions",{method:"POST",credentials:"same-origin",cache:"no-store",
          redirect:"error",signal,headers:{"content-type":"application/json","x-semality-workspace":"1"},
          body:JSON.stringify({action:"thread.reviews",accountId,threadIds})});
        if (!response.ok) throw new RequestError(response.status);
        const rows = await response.json();
        const results = new Map(rows.map(r => [r.threadId,r]));
        for (const id of threadIds) {
          if (!current()) return;
          const ref = group.get(id), thread = conversationKey(ref);
          const row = results.get(id);
          const snapshot = {version:row?.version, pending:row?.result.pending === true, warm};
          function shouldApply() {
            const applied = threadSnapshots.get(thread);
            if (!applied) return true;
            if (applied.version === snapshot.version) {
              // Remember that the chronological listing confirmed this revision,
              // even if its response still showed a pending assessment.
              if (!warm) applied.warm = false;
              return applied.pending && !snapshot.pending;
            }
            if (recheck && applied.version) throw new RequestError(409);
            return !warm || applied.warm;
          }
          if (!shouldApply()) continue;
          let result = row?.result;
          if (result?.envelope) result = await keyring.openThreadReview(unlockedVault,ref,result.envelope);
          if (!current()) return;
          const older = [];
          if (result?.complete) {
            // An outstanding request may originate before the dashboard's date window.
            const missing = new Set(result.requests.map(r => r.messageId).filter(id =>
              !ui.items.has(accountId+"/"+id) && !refs.some(r => r.accountId===accountId && r.messageId===id)));
            if (missing.size) {
              const page = await api("/v1/messages/list",token,signal,{thread:{accountId,threadId:id},limit:100});
              for (const messageId of missing) {
                const sibling = page.messages.find(r => r.messageId===messageId);
                if (!sibling) throw new RequestError(409);
                older.push([sibling,await sourceFor(sibling,token,signal)]);
              }
            }
          }
          // Decryption and older-message reads can finish after the other
          // lookup. Compare again immediately before publishing any changes.
          if (!current()) return;
          if (!shouldApply()) continue;
          snapshot.warm = warm && threadSnapshots.get(thread)?.warm !== false;
          threadSnapshots.set(thread,snapshot);
          const previous = threadStatus.get(thread);
          if (result?.complete) {
            threadStatus.set(thread,"Assessed together");
            for (const messageId of result.members)
              threadRequests.set(accountId+"/"+messageId,result.requests.filter(r => r.messageId===messageId));
            for (const [sibling,source] of older) accept(sibling,source);
          } else if (!result) {
            threadStatus.delete(thread);
          } else {
            threadStatus.set(thread,result.pending ? waitingForThread : "Thread review incomplete. Showing individual message assessments.");
          }
          if (previous || result) {
            changed.add(thread);
            for (const item of ui.items.values()) {
              if (conversationKey(item.ref)!==thread) continue;
              if (!result?.complete || !result.members.includes(item.ref.messageId)) threadRequests.delete(item.key);
              const updated = applyThreadRequests(item);
              ui.items.set(item.key,updated);
              const note = ui.notes.get(item.key);
              if (note) note.carry = activeRequest(updated.kind) && !note.status;
            }
          }
        }
      }
    }
    return changed;
  }
  async function loadReview(retry = true) {
    const keepRows = loadedScope === ui.scope && ui.items.size > 0;
    threadRequests.clear();
    threadStatus.clear();
    threadSnapshots.clear();
    if (!keepRows) clearMessageContext();
    if (threadController) $("details").close();
    clearTimeout(pendingImportTimer);
    ui.loading?.abort();
    ui.interaction++;
    const ctrl = new AbortController(),
      token = ui.token,
      selected = ui.selected;
    ui.loading = ctrl;
    if (!token) return;
    if (loadedScope === undefined) Object.assign(ui, savedQueueView());
    ui.busy = true;
    ui.problem = "";
    ui.complete = false;
    ui.coverage = [];
    ui.seen = 0;
    ui.checked = 0;
    ui.failed = 0;
    ui.denied = 0;
    loadedScope = ui.scope;
    if (!keepRows) {
      ui.items.clear();
      ui.selected = null;
      ui.fullText = null;
    }
    ui.range = reviewWindow(ui.sampleAsOf ? new Date(ui.sampleAsOf) : new Date());
    $("login").hidden = true;
    $("workbench").hidden = false;
    $("refresh").hidden = false;
    $("embedded-lock").hidden = !embedded || !unlockedVault;
    $("coverage-button").hidden = false;
    $("workspace-name").textContent = ui.sample
      ? "Sample workspace"
      : "Local workspace";
    const current = () =>
      !ctrl.signal.aborted && ui.loading === ctrl && ui.token === token;
    paintQueue();
    if (!keepRows) paintReader();
    let readerItem = currentItem();
    if (keepRows && readerItem) {
      const oldPanel = conversation?.panel;
      const extra = !ui.items.has(readerItem.key);
      const opening = $("reader").querySelector(".opening-message");
      clearConversation();
      if (extra || opening) {
        if (extra) {
          conversationPanel(readerItem);
          conversation.extra.set(readerItem.key, readerItem);
        }
        void openItem(readerItem, false);
      } else if (oldPanel?.isConnected) {
        oldPanel.replaceWith(conversationPanel(readerItem));
      }
    }
    const found = new Set();
    const readable = new Set();
    const refreshReader = () => {
      if (ui.selected && !currentItem()) {
        clearMessageContext();
        ui.fullText = null;
        ui.selected = null;
        paintReader();
      }
      if (
        selected &&
        !ui.selected &&
        ui.items.has(selected) &&
        (inView(ui.items.get(selected)) || (ui.pinned && sorted().some(i =>
          conversationKey(i.ref) === conversationKey(ui.items.get(selected).ref))))
      ) {
        void openItem(ui.items.get(selected),false);
      }
      if (selected && !ui.selected && ui.busy) return;
      chooseDefault();
      const next = currentItem();
      if (readerItem && next?.key === readerItem.key && readerContentChanged(readerItem, next)) {
        clearMessageContext();
        void openItem(next,false);
      } else if (next && readerItem?.key === next.key) {
        const pane = $("reader");
        if (next.ref.readState !== readerItem.ref.readState) {
          const label = pane.querySelector(".read-state");
          if (label) setText(label, readLabels[next.ref.readState]);
        }
        const actions = pane.querySelector(".reader-actions");
        if (actions) paintDisposition(next, pane.querySelector(".reader-top"), actions);
        if (conversation?.key === conversationKey(next.ref)) conversation.select(next);
      }
      readerItem = next;
    };
    let store;
    async function rememberRequest(item) {
      if (!store || !activeRequest(item.kind) || storedFollowUps.has(item.key) || ui.notes.get(item.key)?.correction) return;
      try {
        await store.save(item.ref, "", true);
        if (current() && !storedFollowUps.has(item.key)) storedFollowUps.set(item.key, {ref:item.ref,status:""});
      } catch {
        if (current()) ui.problem = "This browser could not save follow-ups.";
      }
    }
    const read = async (ref, cards) => {
      try {
        const source = cards ? cards.get(keyOf(ref)) : await sourceFor(ref, token, ctrl.signal, true);
        if (!current()) return;
        if (!source) throw new RequestError(404);
        if (cards && ref.cacheKey && source.cacheKey === ref.cacheKey) {
          const {cacheKey, ...card} = source;
          await saveCard(ref, null, card).catch(() => {});
          if (!current()) return;
        }
        await rememberRequest(accept(ref, source));
      } catch (err) {
        if (!current() || err.name === "AbortError") return;
        if (err.status === 401) throw err;
        if ([403, 404].includes(err.status)) {
          ui.notes.delete(keyOf(ref));
          ui.denied++;
          ui.items.delete(keyOf(ref));
          storedFollowUps.delete(keyOf(ref));
          await store?.forget(ref).catch(() => {});
        }
        else ui.failed++;
      }
    };
    let lastPaint = -Infinity;
    const paintProgress = (count) => {
      if (!current()) return;
      if (ui.busy) ui.checked += count;
      if (performance.now() - lastPaint < 250) return;
      paintQueue();
      refreshReader();
      lastPaint = performance.now();
    };
    const readBatch = async (refs) => {
      if (!refs.length) return;
      await loadThreadReviews(refs,token,ctrl);
      if (!current()) return;
      const indexed = refs.filter(r => !r.encryptedReview);
      for (let n = 0; n < indexed.length && current(); n += 100) {
        const batch = indexed.slice(n, n + 100);
        const cards = await api("/v1/review/cards", token, ctrl.signal,
          batch.map(({accountId,messageId}) => ({accountId,messageId})), true);
        const byKey = new Map(cards.map(card => [keyOf(card),card]));
        await Promise.all(batch.map(ref => read(ref, byKey)));
        paintProgress(batch.length);
      }
      const privateRefs = refs.filter(r => r.encryptedReview);
      for (let n = 0; n < privateRefs.length && current(); n += 4) {
        const batch = privateRefs.slice(n, n + 4);
        await Promise.all(batch.map(ref => read(ref)));
        paintProgress(batch.length);
      }
    };
    const warmController = new AbortController();
    const warmSignal = AbortSignal.any([ctrl.signal, warmController.signal]);
    async function restorePage(refs, warm = false) {
      const cached = await Promise.all(refs.map(ref => {
        const item = ui.items.get(keyOf(ref));
        if (ref.cacheKey && item?.ref.cacheKey === ref.cacheKey) return {item};
        return cachedCard(ref, unlockedVault, keyring?.openReview).then(source => ({source}), () => ({}));
      }));
      if (!current() || (warm && warmSignal.aborted)) return [];
      if (cached.some(hit => hit.item || hit.source))
        await loadThreadReviews(refs,token,ctrl,{warm,signal:warm ? warmSignal : ctrl.signal});
      if (!current() || (warm && warmSignal.aborted)) return [];
      const missing = [];
      const bookmarks = [];
      let restored = 0, removed = false;
      refs.forEach((ref,i) => {
        const {item,source} = cached[i], key = keyOf(ref);
        if (warm && found.has(key)) return;
        if (ref.cacheKey) readable.add(key);
        if (item) {
          const note = ui.notes.get(key);
          const live = ui.items.get(key);
          if (live) {
            const hasThreadReview = ref.hasThreadSiblings && threadStatus.has(conversationKey(ref));
            const effective = live.base && !hasThreadReview ? live.base : live;
            if (note) {
              note.status = storedFollowUps.get(key)?.status || "";
              note.carry = activeRequest(effective.kind) && !note.status;
              note.ref = ref;
            }
            if (effective !== live || live.ref.readState !== ref.readState || live.ref.hasThreadSiblings !== ref.hasThreadSiblings)
              ui.items.set(key,{...effective,ref});
          }
        } else if (source) accept(ref,source);
        else {
          if (!ref.cacheKey && ui.items.delete(key)) removed = true;
          missing.push(ref);
          return;
        }
        const restoredItem = ui.items.get(key);
        if (restoredItem) bookmarks.push(rememberRequest(restoredItem));
        restored++;
      });
      if (removed) { paintQueue(); refreshReader(); }
      if (restored) paintProgress(warm ? 0 : restored);
      await Promise.all(bookmarks);
      return missing;
    }
    // Recheck queued results while this view is open. Keep the user's selection
    // and draft intact while a different message finishes in the background.
    let pollOffset = 0;
    const schedulePending = () => {
      const waiting = [...ui.items.values()].filter(i => i.assessmentPending && !i.ref.encryptedReview);
      if (!current() || !(workspace || ui.coverage.some(a => a.storage === "indexed"))) return;
      pendingImportTimer = setTimeout(async () => {
        if (!current()) return;
        if (document.hidden || $("details").querySelector(".training-form")) { schedulePending(); return; }
        if (pollOffset >= waiting.length) pollOffset = 0;
        const batch = [...new Set([...waiting.slice(0,32), ...waiting.slice(pollOffset,pollOffset+64)])];
        pollOffset += 64;
        readerItem = currentItem();
        try {
          const range = reviewWindow(ui.sampleAsOf ? new Date(ui.sampleAsOf) : new Date());
          const head = await api("/v1/messages/list", token, ctrl.signal, {
            receivedRange:range, limit:1, ...(ui.scope && {accountIds:[ui.scope]}),
          });
          if (!current()) return;
          const newest = head.messages[0];
          if (range.start !== ui.range.start || (newest && !found.has(keyOf(newest))) ||
              (!newest && found.size) || head.coverage.map(a=>a.accountId).join() !== ui.coverage.map(a=>a.accountId).join()) {
            await loadReview();
            return;
          }
          if (workspace) {
            const changed = await loadThreadReviews([...ui.items.values()].map(i => i.ref),token,ctrl,{recheck:true});
            if (!current()) return;
            if (changed?.size) {
              paintQueue();
              refreshReader();
            }
          }
          if (batch.length) await readBatch(batch.map(i => i.ref));
          if (!current()) return;
          if (batch.length) refreshReader();
        } catch (err) {
          if (!current()) return;
          if ([401,403,404,409].includes(err.status)) { await loadReview(); return; }
        }
        schedulePending();
      }, waiting.length || [...threadStatus.values()].includes(waitingForThread) ? 10000 : 30000);
    };
    const readFollowUps = async () => {
      try {
        followUps ??= import("/review/follow-ups.js").then(module =>
          module.openFollowUps(
            token,
            vaultProfile,
            unlockedVault,
            // Legacy indexed scopes key local follow-ups from the purpose-specific
            // seed, so no session or credential ever becomes an identity here.
            ui.managed ? indexedSeed : "",
          ),
        );
        store = await followUps;
        const beforeRead = new Map(storedFollowUps);
        const records = await store.records();
        if (!current()) return;
        const restored = new Map(records.map(record => [keyOf(record.ref), record]));
        // Records are immutable. Keep writes and removals that committed in
        // this tab while IndexedDB was reading or decrypting its snapshot.
        for (const [key, record] of storedFollowUps)
          if (record !== beforeRead.get(key)) restored.set(key, record);
        for (const key of beforeRead.keys())
          if (!storedFollowUps.has(key)) restored.delete(key);
        storedFollowUps = restored;
      } catch {
        if (!current()) return;
        followUps = null;
        ui.problem = "Local follow-up storage is unavailable in this browser.";
      }
    };
    const list = (body, signal = ctrl.signal) => api("/v1/messages/list", token, signal, body);
    const listBookmarks = (refs, signal) => list({
      accountIds:[refs[0].accountId], messageIds:refs.map(ref => ref.messageId), limit:100, queueCache:true,
    }, signal);
    const bookmarksReady = readFollowUps();
    async function restorePreviousQueue() {
      await bookmarksReady;
      if (!current() || ui.items.size) return;
      // Restore known requests independently of chronological pagination. A new
      // message or a slow first page must not hold up yesterday's open queue.
      const saved = [...storedFollowUps.values()]
        .filter(record => !record.status && (!ui.scope || ui.scope === record.ref.accountId))
        .map(record => record.ref)
        .sort((a,b) => b.receivedAt.localeCompare(a.receivedAt))
        .slice(0,ui.rowLimit);
      for (const refs of Map.groupBy(saved,ref => ref.accountId).values()) {
        for (let offset=0; offset<refs.length; offset+=100) {
          if (warmSignal.aborted || !current()) return;
          let page;
          try { page = await listBookmarks(refs.slice(offset,offset+100), warmSignal); }
          catch (err) {
            if (err.status === 401) throw err;
            break; // The main listing still checks availability and coverage.
          }
          if (warmSignal.aborted || !current()) return;
          await restorePage(page.messages,true);
        }
      }
      if (current() && !warmSignal.aborted && ui.items.size) { paintQueue(); refreshReader(); }
    }
    const opening = restorePreviousQueue().catch(err => {
      if (current() && err.status === 401) signedOut("Your review credential is invalid or has been revoked.");
    });
    try {
      const args = { receivedRange: ui.range, limit: 100, queueCache:true };
      let page;
      if (ui.scope) {
        const catalog = await list({ ...args, limit: 1 });
        if (!current()) return;
        ui.accounts = catalog.coverage;
        updateScope();
        for (const [key, note] of ui.notes)
          if (!ui.accounts.some((a) => a.accountId === note.ref.accountId))
            ui.notes.delete(key);
        if (!ui.accounts.some((a) => a.accountId === ui.scope))
          throw new RequestError(404);
        args.accountIds = [ui.scope];
      }
      // Restore authorized cache hits while listing. Fetch misses after pagination
      // so a slow content read does not hold the next metadata request open.
      const pages = [];
      const cursors = new Set();
      do {
        page = await list(page ? { ...args,cursor:page.nextCursor } : args);
        await bookmarksReady;
        if (!current()) return;
        if (!ui.scope) {
          ui.accounts = page.coverage;
          updateScope();
        }
        ui.coverage = page.coverage;
        ui.complete = page.completeForScope;
        const batch = page.messages.filter((ref) => {
          const key = keyOf(ref);
          if (found.has(key)) return false;
          found.add(key);
          return true;
        });
        ui.seen = found.size;
        pages.push(await restorePage(batch));
        if (!current()) return;
        if (page.nextCursor && cursors.has(page.nextCursor))
          throw new RequestError(409);
        cursors.add(page.nextCursor);
      } while (page.nextCursor);
      warmController.abort();
      await opening;
      if (!current()) return;
      const carry = [];
      for (const [key, saved] of storedFollowUps) {
        if (found.has(key)) continue;
        const note = ui.notes.get(key);
        if (note) {
          note.status = saved.status;
          note.carry = !saved.status && (ui.items.has(key) ? activeRequest(ui.items.get(key).kind) : true);
        } else if (!saved.status) ui.notes.set(key, {ref:saved.ref, carry:true});
      }
      for (const [key, note] of ui.notes) {
        if (!ui.accounts.some((a) => a.accountId === note.ref.accountId)) {
          ui.notes.delete(key);
          continue;
        }
        if (found.has(key) || (ui.scope && note.ref.accountId !== ui.scope))
          continue;
        if (
          note.carry &&
          Date.parse(note.ref.receivedAt) < Date.parse(ui.range.start)
        )
          carry.push({ ...note.ref, readState: "unknown" });
        else ui.notes.delete(key);
      }
      const carried = new Set(carry.map(keyOf));
      let removed = false;
      for (const key of ui.items.keys()) {
        if (!found.has(key) && !carried.has(key)) { ui.items.delete(key); removed = true; }
      }
      if (removed) { paintQueue(); refreshReader(); }
      removed = false;
      for (const refs of pages) {
        if (!current()) return;
        await readBatch(refs);
      }
      // Bookmarks can outlive the seven-day window. Verify them in batches
      // under the same current read grant before restoring their saved cards.
      for (const refs of Map.groupBy(carry, ref => ref.accountId).values()) {
        for (let offset=0; offset<refs.length; offset+=100) {
          const bookmarks = refs.slice(offset,offset+100);
          const result = await listBookmarks(bookmarks);
          if (!current()) return;
          await readBatch(await restorePage(result.messages));
          if (!current()) return;
          const allowed = new Set(result.messages.map(keyOf));
          for (const ref of bookmarks) {
            if (allowed.has(keyOf(ref))) continue;
            if (ui.items.delete(keyOf(ref))) removed = true;
            ui.notes.delete(keyOf(ref));
            storedFollowUps.delete(keyOf(ref));
            await store?.forget(ref).catch(() => {});
            if (!current()) return;
          }
        }
      }
      if (!current()) return;
      if (removed) { paintQueue(); refreshReader(); }
    } catch (err) {
      if ([401,403,404,409].includes(err.status)) warmController.abort();
      else await opening;
      if (!current() || err.name === "AbortError") return;
      if (err.status === 401) {
        signedOut("Your review credential is invalid or has been revoked.");
        return;
      }
      if (err.status === 409 && retry) {
        await loadReview(false);
        return;
      }
      if (err.status === 409) {
        for (const key of ui.items.keys()) if (!readable.has(key)) ui.items.delete(key);
      }
      if (err.status === 404 || err.status === 403) {
        clearMessageContext();
        ui.items.clear();
        ui.selected = null;
        ui.fullText = null;
        paintReader();
      }
      ui.problem =
        err.status === 409
          ? "Mail is updating. Checking again automatically."
          : err.status === 404
            ? "This mailbox is unavailable. Change the mailbox scope."
            : "The gateway could not finish this review.";
      ui.complete = false;
      if (err.status === 409)
        pendingImportTimer = setTimeout(() => { if (current()) void loadReview(false); }, 10000);
    } finally {
      if (current()) {
        ui.busy = false;
        if (
          unlockedVault &&
          !ui.problem &&
          !ui.seen &&
          !ui.coverage.some(a => a.storage === "indexed") &&
          ui.coverage.some((a) => a.reasons.includes("import_in_progress"))
        ) {
          pendingImportTimer = setTimeout(
            () => {
              if (current() && !document.hidden) loadReview();
            },
            ui.sample ? 1000 : 10000,
          );
        }
        paintQueue();
        refreshReader();
        if (!ui.problem) schedulePending();
      }
    }
  }
  function showTrainingExample(item, source, previousReceipt = null) {
    const setting = training;
    if (!setting?.consent) return;
    const form = el("form", "training-form");
    const subject = el("h3","training-subject",item.subject);
    const sender = el("p","mail-sender","Loading sender…");
    const preview = mailPreview(item,subject,sender);
    const context = el("div","training-context");
    context.append(subject,sender,preview);
    const typeLabel = el("label","training-type","What kind of email is this?");
    const type = el("select");
    type.required = true;
    type.append(new Option("Choose an email type",""));
    for (const [value,name] of Object.entries(emailTypes)) type.append(new Option(name,value));
    type.value = source.humanLabels?.emailType ?? item.emailType;
    typeLabel.append(type);
    if (!source.humanLabels?.emailType && item.emailType) typeLabel.append(el("small","hint","Suggested from this message. Change it if needed."));
    const choices = el("fieldset", "training-choices");
    choices.append(el("legend", "", "Does it need your attention?"));
    for (const [value, name] of Object.entries(attentionLabels)) {
      const option = el("label", "training-choice");
      const radio = el("input");
      radio.type = "radio";
      radio.name = "queue";
      radio.value = value;
      radio.required = true;
      if (value === (source.humanLabels?.label ?? (item.kind === "uncertain" ? "uncertain" : activeRequest(item.kind) ? "attention" : "information"))) radio.checked = true;
      option.append(radio, document.createTextNode(name));
      choices.append(option);
    }
    const priorityLabel = el("label","training-type","What priority should this email have?");
    const priority = el("select");
    priority.required = true;
    priority.append(new Option("Choose a priority",""));
    for (const [value,name] of Object.entries(priorities)) priority.append(new Option(name,value));
    priority.value = source.humanLabels?.priority ?? "";
    priorityLabel.append(priority);
    const actionLabel = el("label","training-type","What action should the model recommend?");
    const action = el("select");
    action.required = true;
    action.append(new Option("Choose an action",""));
    for (const [value,name] of Object.entries(actions)) action.append(new Option(name,value));
    action.value = source.humanLabels?.action ?? "";
    actionLabel.append(action);
    const editor = el("section", "training-editor");
    const textLabel = el("label", "", "Text to share");
    const input = el("textarea");
    input.required = true;
    input.maxLength = 7000;
    input.rows = 8;
    if (!previousReceipt) {
      const passage = source.body || source.review?.passage || "";
      input.value = [source.subject, passage !== source.subject ? passage : ""].filter(Boolean).join("\n\n").slice(0, 7000);
    }
    textLabel.append(input);
    const keepTextNote = el("p","hint","The text previously submitted to the collector will be kept while you update its labels.");
    const selected = el("p", "training-selection");
    const recipient = el("p", "training-recipient");
    recipient.append(document.createTextNode(setting.personal ? "Personal training collector · " : "Shared training collector · "),
      el("span", "", setting.destination));
    editor.append(selected, ...(previousReceipt ? [keepTextNote] : [textLabel,el("p", "hint", "Remove any details you want to keep private.")]), recipient);
    const status = el("p", "training-status");
    status.setAttribute("role", "status");
    const footer = el("div", "training-footer");
    const back = button("Back", "arrow-left", "button outline", () => step(false));
    const submit = el("button", "button primary");
    submit.type = "submit";
    footer.append(back, submit);
    let reviewingText = false;
    function step(next, focus = true) {
      reviewingText = next;
      editor.hidden = !next;
      input.disabled = !next || !!previousReceipt;
      typeLabel.hidden = next;
      choices.hidden = next;
      priorityLabel.hidden = next;
      actionLabel.hidden = next;
      context.querySelector(".mail-preview").hidden = next;
      back.hidden = !next;
      status.textContent = "";
      $("dialog-title").textContent = next ? "Review training example" : (previousReceipt ? "Update training labels" : "Label for training");
      submit.textContent = next ? (previousReceipt ? "Approve label update" : "Approve and send example") : (previousReceipt ? "Review label changes" : "Review training text");
      if (next) selected.textContent = [emailTypes[type.value], attentionLabels[choices.querySelector(":checked").value], priorities[priority.value], actions[action.value]].join(" · ");
      if (focus) (next ? (previousReceipt ? submit : input) : type).focus();
    }
    let id = crypto.randomUUID();
    form.oninput = () => { if (!previousReceipt) id = crypto.randomUUID(); status.textContent = ""; };
    const fields = el("div", "training-fields");
    fields.append(context, typeLabel, choices, priorityLabel, actionLabel, editor);
    form.append(fields, status, footer);
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      const queue = choices.querySelector(":checked")?.value;
      if (!queue || !Object.hasOwn(emailTypes,type.value) || !Object.hasOwn(priorities,priority.value) || !Object.hasOwn(actions,action.value)) return;
      if (!reviewingText) return step(true);
      if (!previousReceipt && !input.value.trim()) {
        status.textContent = "Enter the text you want to contribute.";
        input.focus();
        return;
      }
      if (!ui.token || training?.consent !== setting.consent || ui.selected !== item.key) {
        status.textContent = "The message or training preference changed. Reopen the example before sending.";
        return;
      }
      input.disabled = back.disabled = submit.disabled = true;
      status.textContent = "Sending…";
      let confirmation;
      try {
        const response = await fetch("/api/workspace/actions", {
          method: "POST", credentials: "same-origin", redirect: "error", signal: lifetime.signal,
          headers: { "content-type": "application/json", "x-semality-workspace": "1" },
          body: JSON.stringify({ action: "training.send", approved: true, consent: setting.consent,
            id, source: "mailbox", accountId: item.ref.accountId, messageId: item.ref.messageId,
            label: queue, emailType:type.value, priority:priority.value, recommendedAction:action.value,
            ...(previousReceipt ? {replace:true,receipt:previousReceipt} : {input:input.value}) }),
        });
        if (!response.ok) {
          if (ui.managed && response.status === 401) return void signedOut();
          status.textContent = response.status === 403 || response.status === 401
            ? "Sharing is unavailable. Check your sign-in and training preference."
            : "Delivery could not be confirmed. You can retry this example.";
          return;
        }
        confirmation = await response.json();
      } catch {
        status.textContent = "Delivery could not be confirmed. You can retry this example.";
        return;
      } finally {
        if (!confirmation) {
          input.disabled = !!previousReceipt;
          back.disabled = submit.disabled = false;
        }
      }
      const {receipt, alreadySent} = confirmation;
      const current = () => ui.token && training?.consent === setting.consent && training.policy === setting.policy;
      if (!current()) return;
      status.textContent = "Delivery confirmed. Refreshing saved labels…";
      // Saving labels changes the source version. Reopen from the committed record,
      // including when the collector confirms a retry of an earlier submission.
      if (ui.selected === item.key) {
        selectedReceipt = {key:item.key+"/"+setting.policy,value:Promise.resolve({receipt})};
        let saved;
        try {
          saved = await sourceFor(item.ref, ui.token, lifetime.signal);
        } catch (error) {
          if (current() && error.status === 401) return signedOut();
          if (current()) void loadReview();
        }
        if (!current()) return;
        if (saved && ui.selected === item.key) {
          const note = ui.notes.get(item.key);
          if (note) {
            delete note.correction;
            delete note.topic;
          }
          accept(item.ref, saved, ui.items.has(item.key) ? ui.items : conversation?.extra);
          paintQueue();
          chooseDefault();
          paintReader();
        }
      }
      if (form.isConnected && $("details").open)
        showReceipt(receipt, {updated:!!previousReceipt, alreadySent});
    };
    step(false, false);
    dialog(previousReceipt ? "Update training labels" : "Label for training", [form], {closedBy:"any"});
  }
  window.addEventListener("message", event => {
    if (root !== document || location.pathname !== "/review/embedded" || event.origin !== location.origin ||
        event.source !== parent || event.data?.type !== "semality.training") return;
    setTraining(event.data.training);
  }, { signal: lifetime.signal });
  function setTraining(value) {
    const next = trainingSetting(value);
    if (training?.consent === next?.consent && training?.policy === next?.policy) return;
    selectedReceipt = null;
    training = next;
    if ($("details").querySelector(".training-form")) $("details").close();
    if (ui.token) paintReader();
  }
  function trainingSetting(value) {
    if (!value || typeof value !== "object") return null;
    return {
      personal: value.personal === true,
      destination: typeof value.destination === "string" ? value.destination : "",
      policy: typeof value.policy === "string" ? value.policy : "",
      consent: typeof value.consent === "string" ? value.consent : null,
    };
  }
  function lock(message = "", status = ui.managed ? "signed-out" : "credential") {
    clearMessageContext();
    ui.loading?.abort();
    ui.interaction++;
    unlockAttempt++;
    clearTimeout(pendingImportTimer);
    clearTimeout(expiryTimer);
    nextExpiry = Infinity;
    vaultProfile = null;
    unlockedVault?.hybrid?.clear();
    unlockedVault = null;
    $("vault").hidden = true;
    $("passphrase").value = $("passphrase-confirm").value = "";
    $("recovery-phrase").value = "";
    $("vault-error").textContent = "";
    $("generated-passphrase").value = "";
    account = null;
    followUps = null;
    loadedScope = undefined;
    storedFollowUps = new Map();
    threadRequests.clear();
    threadStatus.clear();
    threadSnapshots.clear();
    ui.token = "";
    ui.scope = "";
    ui.accounts = [];
    ui.coverage = [];
    ui.range = null;
    ui.items.clear();
    ui.notes.clear();
    ui.selected = null;
    ui.pinned = false;
    ui.fullText = null;
    ui.view = "attention";
    ui.marketingOnly = false;
    ui.busy = false;
    $("workbench").hidden = true;
    $("reader").replaceChildren();
    $("rows").removeAttribute("aria-busy");
    queueList.clear();
    $("views").replaceChildren();
    $("details").close();
    $("dialog-content").replaceChildren();
    clearToast();
    $("workbench").classList.remove("reading");
    $("login").hidden = false;
    $("credential").value = "";
    $("login-error").textContent = message;
    const [title, help] = {
      "signed-out": ["Signed out", "Sign in to Semality to open Action Items."],
      "unavailable": ["Action Items unavailable", "Try again to reconnect to the dashboard."],
      "no-mailbox": ["Choose a mailbox", "Select a mailbox in Workspace settings to see its action items."],
      "credential": ["Mailbox access", "Enter the review credential issued for the mailboxes you want to see."],
    }[status];
    $("login").querySelector("h2").textContent = title;
    $("login").querySelector("p").textContent = help;
    $("login-form").hidden = $("credential-help").hidden = status !== "credential";
    $("retry-session").hidden = status !== "unavailable";
    $("review-signin").hidden = status !== "signed-out" && status !== "no-mailbox";
    $("review-signin").href = status === "no-mailbox" ? "/dashboard/settings" : "/dashboard/review";
    $("review-signin").textContent = status === "no-mailbox" ? "Open Workspace settings" : "Go to dashboard";
    $("coverage-button").hidden = true;
    $("refresh").hidden = true;
    $("embedded-lock").hidden = true;
    $("workspace-name").textContent = ui.sample
      ? "Sample workspace"
      : "Local workspace";
    updateScope();
    paintHeader();
  }
  // A 401 in account mode means the session ended; the bearer wording stays for
  // standalone and sample mode.
  function signedOut(message = "") {
    return lock(
      ui.managed
        ? "Your session ended. Sign in again to open Action Items."
        : message,
    );
  }
  function dialog(title, nodes, {closedBy = "closerequest"} = {}) {
    $("dialog-title").textContent = title;
    $("dialog-content").replaceChildren(...nodes);
    $("details").setAttribute("aria-labelledby", "dialog-title");
    $("details").setAttribute("closedby", closedBy);
    if (!$("details").open) $("details").showModal();
  }
  async function openSummary(item, kind) {
    threadController?.abort();
    const ctrl = new AbortController(), token = ui.token;
    threadController = ctrl;
    const status = el("p","hint","Reading the permitted mail and preparing your summary…");
    status.setAttribute("role","status");
    const points = el("div","summary-points");
    points.setAttribute("aria-busy","true");
    dialog(kind === "message" ? "Message summary" : "Conversation summary", [status,points]);
    const current = () => !ctrl.signal.aborted && threadController === ctrl && ui.token === token && $("details").open;
    try {
      const result = await workspaceAction(kind + ".summarize",item.ref,ctrl.signal);
      if (!current()) return;
      const coverage = [result.count === 1 ? "Based on one readable message." : "Based on " + result.count + " readable messages."];
      if (result.older) coverage.push("Additional messages were left out.");
      if (result.limitedHistory) coverage.push("Mailbox history is limited.");
      if (result.incomplete || result.unavailable) coverage.push("Some mail may be missing.");
      if (result.clipped) coverage.push("Only part of the text was assessed.");
      if (result.omittedDeadline) coverage.push("A passage with a possible deadline was left out. Check the " +
        (kind === "message" ? "original message." : "conversation."));
      status.textContent = coverage.join(" ");
      const labels = {update:"Update",request:"Outstanding request",context:"Earlier context",unclear:"Needs clarification"};
      for (const point of result.points) {
        const block = el("section","source-section");
        const citation = el("details","summary-citation");
        citation.append(el("summary","", (point.subject || "(No subject)") + " · " + moment(point.receivedAt)));
        citation.addEventListener("toggle", async () => {
          if (!citation.open || citation.childElementCount > 1) return;
          const original = el("p","full-body","Loading source…");
          citation.append(original);
          try {
            const preview = await workspaceAction("message.preview",{accountId:item.ref.accountId,messageId:point.messageId},ctrl.signal);
            if (current()) original.textContent = preview.text || preview.subject || "No readable text.";
          } catch (error) {
            if (current() && (error.status === 401 || error.status === 403 || error.status === 404)) {
              points.replaceChildren(); status.textContent = "Access to a source changed. Run the summary again.";
            } else if (current()) original.textContent = "The original could not be loaded.";
          }
        });
        block.append(el("h3","section-label",labels[point.role]),el("blockquote","evidence",point.quote),citation);
        points.append(block);
      }
      if (!result.points.length) points.append(el("p","hint","No supported summary points were found."));
    } catch (error) {
      if (!current()) return;
      status.textContent = error.status === 409 ? "The source changed. Run the summary again." :
        error.status === 401 ? "Sign in to the dashboard to summarize this mail." :
        error.code === "local_privacy_analysis_failed" ? "The local redaction service is unavailable." :
        error.code === "summary_model_unavailable" ? "The summary model is unavailable." :
        "A verified summary is unavailable for this mail.";
      points.append(button("Retry summary",null,"button outline",() => openSummary(item,kind)));
    } finally { if (current()) points.setAttribute("aria-busy","false"); }
  }
  function conversationPanel(item) {
    const key = conversationKey(item.ref);
    if (conversation?.key === key) {
      conversation.select(item);
      return conversation.panel;
    }
    clearConversation();
    const controller = new AbortController(), token = ui.token;
    const panel = el("section", "conversation-panel");
    panel.setAttribute("aria-label", "Conversation");
    const heading = el("div", "conversation-heading");
    heading.append(el("h3", "", "Conversation"));
    if (summariesAvailable) heading.append(button("Summarize conversation", "layers-3", "link-button",
      () => openSummary(currentItem(), "thread")));
    const status = el("p", "hint", "Loading messages…");
    status.setAttribute("role", "status");
    const entries = el("div", "conversation-messages");
    const more = button("Show older messages", null, "link-button", () => load());
    more.hidden = true;
    const reviewStatus = el("p","hint");
    panel.append(heading, status, reviewStatus, entries, more);
    let cursor, partial = false, selected = item;
    const members = new Map(), extra = new Map();
    function select(next) {
      selected = next;
      setText(reviewStatus, threadStatus.get(key) ?? "");
      for (const b of entries.children) {
        const isSelected = b.dataset.key === next.key;
        setAttribute(b, "aria-current", String(isSelected));
        const status = ui.notes.get(b.dataset.key)?.status;
        const label = currentItem(b.dataset.key)?.label;
        setText(b.querySelector("small"), [isSelected ? "Selected" : "", status === "done" ? "Completed" :
          status === "dismissed" ? "Dismissed" : label].filter(Boolean).join(" · "));
      }
    }
    conversation = {key, panel, controller, extra, select};
    const current = () => !controller.signal.aborted && ui.token === token;
    async function load() {
      more.hidden = true;
      try {
        const page = await api("/v1/messages/list", token, controller.signal, {
          thread: {accountId:item.ref.accountId, threadId:item.ref.threadId}, limit:8, queueCache:true, ...(cursor && {cursor}),
        });
        if (!current()) return;
        for (let ref of page.messages) {
          const id = keyOf(ref);
          if (members.has(id)) continue;
          const known = currentItem(id);
          let subject = ref.cacheKey && known?.ref.cacheKey === ref.cacheKey ? known.subject : null;
          if (!subject) {
            try {
              const source = await sourceFor(ref, token, controller.signal);
              if (!current()) return;
              const accepted = currentItem(id);
              if (accepted !== known) {
                // Source versions are opaque. Keep the copy accepted during this lookup.
                if (!accepted || accepted.version !== ui.notes.get(id)?.version) {
                  partial = true;
                  continue;
                }
                ref = accepted.ref;
                subject = accepted.subject;
              } else if (known && known.version !== source.sourceVersion) {
                subject = replaceChangedSource(ref, source).subject;
              } else {
                trackSource(ref, source);
                subject = source.subject || "(No subject)";
              }
            }
            catch (error) {
              if (![403,404].includes(error.status)) throw error;
              partial = true;
              continue;
            }
          }
          if (!current()) return;
          members.set(id, ref);
          const b = button(subject, null, "conversation-message", async () => {
            const known = currentItem(id);
            if (known) return openItem(known);
            const turn = ++ui.interaction;
            try {
              const source = await sourceFor(ref,token,controller.signal);
              if (!current() || turn !== ui.interaction) return;
              const next = accept(ref,source,ui.items.has(id) ? ui.items : extra);
              await openItem(next);
            } catch (error) {
              if (!current() || turn !== ui.interaction) return;
              if ([401,403,404].includes(error.status)) return loadReview();
              toast("Could not open this message. Try again.");
            }
          });
          b.dataset.key = id;
          const when = el("time","",moment(ref.receivedAt));
          when.dateTime = ref.receivedAt;
          b.prepend(when);
          b.append(el("small", ""));
          entries.append(b);
        }
        if (!current()) return;
        partial ||= !page.completeForScope;
        cursor = page.nextCursor;
        more.hidden = !cursor;
        more.textContent = "Show older messages";
        status.textContent = members.size + (cursor ? "+" : "") + (members.size === 1 && !cursor ? " available message" : " available messages") +
          (members.size > 1 ? " · Newest first" : "") + (partial ? " · Mailbox coverage is incomplete" : "");
        select(selected);
      } catch (error) {
        if (!current()) return;
        if (error.status === 401) return signedOut("Your review credential has expired or was revoked.");
        if ([403,404,409].includes(error.status)) {
          entries.replaceChildren();
          members.clear();
          extra.clear();
          if (ui.selected && !currentItem()) {
            ui.selected = null;
            ui.fullText = null;
            paintReader();
            chooseDefault();
          }
          cursor = null;
        }
        status.textContent = "Conversation history could not be loaded.";
        more.textContent = "Retry conversation";
        more.hidden = false;
      }
    }
    void load();
    return panel;
  }
  const reasonText = {
    history_start_limit:
      "Part of the window predates the selected import history.",
    import_in_progress: "The first import is still in progress.",
    stale_checkpoint: "Mail after the last completed sync may still arrive.",
    messages_unavailable:
      "Some messages in the selected collections could not be imported.",
  };
  function showCoverage() {
    const nodes = [
      el(
        "p",
        "",
        moment(ui.range.start) + " – " + moment(ui.range.end) + " (local time).",
      ),
    ];
    if (!ui.coverage.length)
      nodes.push(el("p", "", "No accessible accounts reported coverage."));
    for (const a of ui.coverage) {
      const box = el("div", "account-line");
      box.append(
        labelMailbox(el("h3"), a.accountId),
        el(
          "p",
          "",
          a.storage === "private"
            ? "Private review · The browser decrypts saved reviews."
            : "Indexed mailbox · The gateway stores searchable message text.",
        ),
        el(
          "p",
          "",
          a.asOf
            ? "Last completed sync · " + moment(a.asOf)
            : "No completed sync yet.",
        ),
      );
      if (a.reasons.length) {
        const ul = el("ul");
        for (const reason of a.reasons)
          ul.append(
            el("li", "", reasonText[reason] ?? "Coverage is incomplete."),
          );
        box.append(ul);
      } else
        box.append(
          el(
            "p",
            "",
            "The gateway covers this window in the granted collections.",
          ),
        );
      nodes.push(box);
    }
    if (
      ui.denied ||
      ui.failed ||
      ui.busy ||
      ui.problem ||
      [...ui.items.values()].some((i) => i.assessmentPending)
    )
      nodes.push(
        el("p", "", "The review has not assessed every source in this window."),
      );
    const limits = reviewLimitNotice();
    if (limits) nodes.push(el("p", "", limits));
    dialog("Review coverage", nodes);
  }
  $("workspace").addEventListener("click", () => {
    const nodes = [
      el(
        "p",
        "",
        ui.sample
          ? "This workspace uses synthetic mail in a temporary local database."
          : ui.managed
            ? "Action Items shows the mailboxes you selected in Workspace settings."
            : "Action Items shows mailboxes included in your review credential.",
      ),
      el(
        "p",
        "",
        "Drafts and temporary corrections stay in this tab. Follow-up decisions are saved in this browser.",
      ),
      el("semality-appearance"),
    ];
    if (ui.token && (!ui.managed || unlockedVault))
      nodes.push(
        button("Lock Action Items", "log-out", "button outline", () => ui.managed ? lockAndReopen() : lock()),
      );
    else if (ui.sample)
      nodes.push(
        button("Open sample queue", "inbox", "button primary", () => {
          $("details").close();
          boot();
        }),
      );
    dialog(ui.sample ? "Sample workspace" : "Local workspace", nodes);
  });
  $("coverage-button").addEventListener("click", showCoverage);
  $("close-dialog").addEventListener("click", () => $("details").close());
  $("toast").addEventListener("pointerenter", () => clearTimeout(toastTimer));
  $("toast").addEventListener("pointerleave", scheduleToastDismissal);
  $("toast").addEventListener("focusin", () => clearTimeout(toastTimer));
  $("toast").addEventListener("focusout", () => queueMicrotask(scheduleToastDismissal));
  $("details").addEventListener("close", () => {
    threadController?.abort();
    threadController = null;
    $("dialog-content").replaceChildren();
  });
  $("scope").addEventListener("change", () => {
    ui.scope = $("scope").value;
    ui.selected = null;
    $("workbench").classList.remove("reading");
    loadReview();
  });
  $("refresh").addEventListener("click", () => loadReview());
  $("embedded-lock").addEventListener("click", lockAndReopen);
  async function lockAndReopen() {
    if (ui.managed && vaultProfile?.key) {
      unlockAttempt++;
      try {
        await device.forgetKey(vaultProfile);
        await (await import("/review/portable-vault.js")).forgetPortableVault({ explicit: true });
        signOutChannel?.postMessage({ type: "lock-reviews" });
      } catch {
        return lock("This browser could not forget the saved key.", "unavailable");
      }
    }
    lock();
    await booting;
    void boot();
  }
  $("login-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const token = $("credential").value.trim();
    $("credential").value = "";
    if (!/^review_[a-f0-9]{64}$/.test(token)) {
      $("login-error").textContent =
        "Enter a local review credential beginning with review_.";
      return;
    }
    beginReview(token);
  });
  // Only content-free sign-out and lock signals travel between tabs.
  const signOutChannel =
    typeof BroadcastChannel === "function"
      ? new BroadcastChannel("semality-account")
      : null;
  signOutChannel?.addEventListener("message", async (event) => {
    if (event.data?.type === "lock-reviews" && ui.managed) {
      await (await import("/review/portable-vault.js")).forgetPortableVault();
      lock();
      const attempt = unlockAttempt;
      await booting;
      if (attempt === unlockAttempt) void boot();
      return;
    }
    if (event.data?.type === "sign-out" && ui.managed) {
      lock("Your session ended. Sign in again to open Action Items.");
    } else if (event.data?.type === "lock-reviews" && ui.managed && vaultProfile) {
      lock();
      void boot();
    }
  });
  addEventListener("focus", () => {
    // Recheck the account before reloading mail content after a long absence.
    if (active() && ui.managed && document.visibilityState === "visible") void boot();
  }, { signal: lifetime.signal });
  function hideMail() {
    clearMessageContext();
    ui.loading?.abort();
    ui.busy = false;
    $("rows").removeAttribute("aria-busy");
    ui.interaction++;
    clearToast();
    ui.items.clear();
    ui.fullText = null;
    queueList.clear();
    $("reader").replaceChildren();
    $("views").replaceChildren();
    $("summary").textContent = "";
    if ($("details").open) $("details").close();
    $("dialog-content").replaceChildren();
  }
  document.addEventListener("visibilitychange", () => {
    if (!ui.token || !$("vault").hidden || !ui.range) return;
    if (document.hidden) hideMail();
    else loadReview();
  }, { signal: lifetime.signal });
  // Recheck visible sources even if this tab stays in front while grants change.
  // A stable selected source preserves the owner's current edit and caret.
  const recheck = setInterval(() => {
    if (
      !ui.token ||
      !$("vault").hidden ||
      document.hidden ||
      !active() ||
      ui.busy ||
      $("details").querySelector(".training-form") ||
      !ui.range
    )
      return;
    if (
      root.activeElement?.id === "reply-draft" &&
      new Date(ui.range.end).toDateString() ===
        new Date(ui.sampleAsOf ?? Date.now()).toDateString() &&
      ui.selected &&
      currentItem()
    )
      verified(currentItem(), () => {});
    else loadReview();
  }, 120000);
  window.addEventListener("pagehide", () => lock(), { signal: lifetime.signal });
  window.addEventListener("pageshow", (event) => {
    if (event.persisted && active()) boot();
  }, { signal: lifetime.signal });
  const hasRecoveryUnlock = () => !!vaultProfile.recoveryWrap || !!(vaultProfile.passwordUnlock && vaultProfile.portable);
  function showUnlock(usePhrase = false, showBackup = false) {
    const setup = !vaultProfile.key;
    const generated = setup && !ui.managed && !ui.sample;
    const passwordUnlock = ui.managed && vaultProfile.passwordUnlock;
    const canSwitch = ui.managed && hasRecoveryUnlock();
    $("login").hidden = true;
    $("vault").hidden = false;
    paintHeader();
    const canUsePasskeys = ui.managed && passkeys?.supportsPasskeys();
    const passkeyReady = canUsePasskeys && vaultProfile.unlockPasskeys?.length > 0;
    const passkeyFirst = !passwordUnlock && passkeyReady && !showBackup;
    const offerLink = canSwitch && canUsePasskeys && !passkeyReady;
    $("vault-passkey").hidden = !passkeyReady;
    $("vault-passkey").classList.toggle("primary", !!passkeyFirst);
    $("link-review-passkey").hidden = !offerLink;
    $("vault-form").hidden = passkeyFirst || usePhrase;
    $("recover-form").hidden = passkeyFirst || !usePhrase;
    $("vault-cancel").hidden = ui.managed;
    $("other-unlock").hidden = !canSwitch && !passkeyFirst;
    $("other-unlock").textContent = usePhrase && !passkeyFirst ? (passwordUnlock ? "Use your account password" : "Use a previously created review passphrase") : "Use recovery phrase instead";
    $("vault-error").textContent = "";
    $("passphrase").value = $("passphrase-confirm").value = $("recovery-phrase").value = "";
    $("generated-passphrase-row").hidden = !generated;
    $("generated-passphrase").value = generated ? crypto.randomUUID() : "";
    $("passphrase-label").textContent = passwordUnlock ? "Account password" : "Review passphrase";
    $("passphrase-label").hidden = $("passphrase").hidden = $("passphrase").disabled = generated;
    $("vault-rewrap").hidden = setup || ui.managed || ui.sample;
    $("vault-title").textContent = setup ? "Set up Action Items" : "Unlock Action Items";
    $("confirm-row").hidden = !setup || ui.managed;
    $("passphrase-confirm").required = setup && !ui.managed;
    $("passphrase").autocomplete = setup ? "new-password" : "current-password";
    $("passphrase").minLength = setup ? 15 : 1;
    $("vault-submit").textContent = setup ? "Create encryption key" : "Unlock Action Items";
    $("vault-submit").disabled = $("recover-submit").disabled = $("other-unlock").disabled = false;
    $("vault-help").textContent = usePhrase
      ? setup
        ? "Enter the recovery phrase you saved when you created your account. This sets up Action Items in this browser."
        : "Enter your account recovery phrase to open saved reviews in this browser."
      : passwordUnlock ? "Enter your Semality account password to open saved reviews." : ui.managed
        ? "Enter the review passphrase you previously created for this key."
        : setup
          ? ui.sample
            ? "Choose a throwaway passphrase of at least 15 characters to see the fictional sample reviews."
            : "Save and confirm the generated unlock secret. It protects your saved reviews."
          : "Your passphrase unlocks saved reviews in this browser.";
    if (passkeyFirst) $("vault-help").textContent = "Use your device screen lock to open your saved reviews.";
    if (offerLink && usePhrase) $("vault-help").textContent = "To open reviews with a passkey, link it to your review key once in Security. You can also open reviews here with your backup phrase.";
    const field = usePhrase ? "recovery-phrase" : generated ? "generated-passphrase" : "passphrase";
    $(passkeyFirst ? "vault-passkey" : offerLink && usePhrase ? "link-review-passkey" : field).focus();
  }
  async function openVault(profile, key) {
    const attempt = unlockAttempt;
    let hybrid, portable;
    if (ui.managed && profile.portable) {
      const { managedHybrid } = await import("/review/hybrid.js");
      portable = await (await import("/review/portable-vault.js")).unlockedVaultKey(profile.portable.username);
      hybrid = await managedHybrid(profile, key, (path, body) => startupRequest(path, MANAGED, body), () => portable);
    }
    if (attempt !== unlockAttempt) { hybrid?.clear(); return; }
    if (profile.hybrid && !hybrid) {
      vaultProfile = profile;
      showUnlock();
      return;
    }
    unlockedVault?.hybrid?.clear();
    vaultProfile = profile;
    unlockedVault = {
      hybrid,
      hybridActive: !!(hybrid || profile.hybrid),
      cacheKey: hybrid ? portable?.key : null,
      key,
      keyId: profile.key.keyId,
      tenant: profile.tenant,
      recipient: profile.recipient,
    };
    $("passphrase").value = $("passphrase-confirm").value = $("recovery-phrase").value = "";
    $("generated-passphrase").value = "";
    $("vault").hidden = true;
    return loadReview();
  }
  async function beginReview(token) {
    if (ui.token && ui.token !== token) lock();
    const attempt = ++unlockAttempt;
    ui.token = token;
    try {
      const profile = await startupRequest(ui.managed ? "/api/account/recovery/review-key" : "/v1/review/key", token);
      if (attempt !== unlockAttempt) return;
      if (!ui.managed && !profile.required) return loadReview();
      keyring = await import("/review/keyring.js");
      if (ui.managed) {
        device = await import("/review/device-key.js");
        passkeys = await import("/review/passkeys.js");
      }
      const portable = ui.managed && profile.key ? await import("/review/portable-vault.js") : null;
      const remembered = portable ? (await portable.openLegacyRecipient(profile) ?? (profile.passwordUnlock ? null : await device.rememberedKey(profile))) : null;
      if (attempt !== unlockAttempt) return;
      // Keep asynchronous recipient setup inside this try so a failed worker
      // or enrollment request reaches the retry screen.
      if (remembered) return await openVault(profile, remembered);
      if (ui.managed && !profile.key && profile.passwordUnlock) {
        const vault = await (await import("/review/portable-vault.js")).unlockedVaultKey(account.username);
        if (attempt !== unlockAttempt) return;
        if (vault) {
          let enrolled;
          try {
            enrolled = await device.enrollKey(profile, null, account.username, body => {
              if (attempt !== unlockAttempt) throw new DOMException("Review setup cancelled.", "AbortError");
              return startupRequest("/v1/review/key", MANAGED, body);
            });
          } catch (error) {
            if (error.status === 409 && attempt === unlockAttempt) {
              const winner = await startupRequest("/api/account/recovery/review-key", token);
              if (attempt === unlockAttempt && winner.key) return beginReview(token);
            }
            throw error;
          }
          if (attempt !== unlockAttempt) return;
          const saved = await startupRequest("/api/account/recovery/review-key", token);
          if (attempt !== unlockAttempt) return;
          return await openVault(saved, enrolled.key);
        }
      }
      vaultProfile = profile;
      showUnlock(ui.managed && !profile.passwordUnlock && (!profile.key || !!profile.recoveryWrap));
      if (ui.managed && !profile.key && !profile.passwordUnlock) {
        $("recover-submit").disabled = true;
        const status = await startupRequest("/api/account/recovery", token);
        if (attempt !== unlockAttempt) return;
        $("recover-submit").disabled = !status.phraseResetAvailable;
        if (!status.phraseResetAvailable)
          $("vault-help").textContent = "Replace your recovery phrase in Security to set up Action Items.";
      }
    } catch (err) {
      if (attempt !== unlockAttempt) return;
      if (err.status === 401)
        return signedOut("Your review credential has expired or has been revoked.");
      lock("Could not open Action Items.", ui.managed ? "unavailable" : "credential");
    }
  }
  $("vault-passkey").addEventListener("click", async () => {
    if (!vaultProfile || $("vault-submit").disabled || $("recover-submit").disabled) return;
    const attempt = ++unlockAttempt, profile = vaultProfile;
    const current = () => attempt === unlockAttempt;
    $("vault-passkey").disabled = true;
    try {
      const save = await device.beginKeySave(current);
      if (!current()) return;
      const key = await passkeys.unlockWithPasskey(profile, current);
      if (!current()) return;
      if (!profile.portable) await save(profile, key);
      if (current()) await openVault(profile, key);
    } catch {
      if (attempt === unlockAttempt) $("vault-error").textContent = "Could not unlock with this passkey. Try again or use your recovery phrase.";
    } finally { $("vault-passkey").disabled = false; }
  });
  $("retry-session").addEventListener("click", () => {
    $("login").hidden = true;
    paintHeader();
    void boot();
  });
  $("other-unlock").addEventListener("click", () => {
    unlockAttempt++;
    showUnlock(hasRecoveryUnlock() && $("recover-form").hidden, true);
  });
  $("vault-cancel").addEventListener("click", () => lock());
  $("vault-rewrap").addEventListener("click", () => {
    $("generated-passphrase").value = crypto.randomUUID();
    $("generated-passphrase-row").hidden = $("confirm-row").hidden = false;
    $("passphrase-confirm").required = true;
    $("vault-submit").textContent = "Save replacement passphrase";
    $("vault-rewrap").hidden = true;
    $("generated-passphrase").focus();
  });
  $("vault-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const token = ui.token;
    let profile = vaultProfile;
    if (!profile || $("vault-submit").disabled) return;
    const generated = $("generated-passphrase").value;
    const secret = (profile.key ? "" : generated) || $("passphrase").value;
    if (!profile.key && secret === token) {
      $("vault-error").textContent = "Choose a passphrase different from your review credential.";
      return;
    }
    if (!profile.passwordUnlock && (!profile.key || generated) && (generated || secret) !== $("passphrase-confirm").value) {
      $("vault-error").textContent = "Enter the same passphrase in both fields.";
      return;
    }
    const attempt = ++unlockAttempt;
    $("vault-submit").disabled = true;
    $("other-unlock").disabled = true;
    $("vault-error").textContent = "";
    try {
      if (ui.managed && profile.passwordUnlock) {
        $("passphrase").value = "";
        await (await import("/dashboard/account.js")).unlockWithPassword(secret);
        if (attempt === unlockAttempt) await beginReview(token);
        return;
      }
      const save = ui.managed && await device.beginKeySave(() => attempt === unlockAttempt);
      if (!profile.key) {
        const { publicKey, wrappedPrivateKey } = await keyring.createKey(secret);
        if (attempt !== unlockAttempt) return;
        profile = await api("/v1/review/key", token, undefined, { publicKey, wrappedPrivateKey });
      }
      const { key, jwk } = await keyring.unlockKey(profile, secret);
      if (!ui.managed && generated && !$("passphrase").disabled) {
        const replacement = await keyring.standaloneRewrap(profile, jwk, generated);
        if (attempt !== unlockAttempt) return;
        profile = await api("/v1/review/key", token, undefined, replacement);
      }
      if (attempt !== unlockAttempt) return;
      if (save) await save(profile, key);
      if (attempt === unlockAttempt) await openVault(profile, key);
    } catch (err) {
      if (attempt !== unlockAttempt) return;
      if (err.status === 401) return signedOut("Your review credential has expired or has been revoked.");
      if (err.status === 403) return lock("Access to Action Items is unavailable.");
      if (err.status === 409) return void await beginReview(token);
      $("vault-error").textContent = profile.passwordUnlock ? "That account password could not unlock your reviews." : profile.key
        ? "Could not unlock Action Items. Check the passphrase and try again."
        : "Could not create the review key. Try again.";
    } finally {
      if (attempt === unlockAttempt) {
        $("vault-submit").disabled = false;
        $("other-unlock").disabled = false;
      }
    }
  });
  $("recover-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const profile = vaultProfile;
    if (!ui.managed || !account || !profile || $("recover-submit").disabled) return;
    const attempt = ++unlockAttempt;
    const current = () => attempt === unlockAttempt;
    const phrase = $("recovery-phrase").value;
    const username = account.username;
    $("recovery-phrase").value = "";
    $("recover-submit").disabled = $("other-unlock").disabled = true;
    $("vault-error").textContent = "";
    try {
      if (profile.key) {
        let key;
        if (profile.portable) {
          const portable = await import("/review/portable-vault.js");
          await portable.openVaultWithRecovery(profile, phrase, current);
          key = await portable.openLegacyRecipient(profile);
        }
        if (!key && attempt === unlockAttempt) ({key} = await device.restoreKey(profile, phrase, username, current));
        if (attempt === unlockAttempt) await openVault(profile, key);
      } else {
        const enrolled = await device.enrollKey(profile, phrase, username, (body) => {
          if (attempt !== unlockAttempt) throw new Error("Review was closed");
          return api("/v1/review/key", MANAGED, undefined, body);
        }, { current });
        if (attempt !== unlockAttempt) return;
        const saved = await api("/api/account/recovery/review-key",MANAGED);
        if (attempt === unlockAttempt) await openVault(saved, enrolled.key);
      }
    } catch (err) {
      if (attempt !== unlockAttempt) return;
      if (err.status === 401) return signedOut();
      if (err.status === 409) return void await beginReview(MANAGED);
      $("vault-error").textContent = /^Recovery phrase (must be 24 words|is not valid)$/.test(err.message)
        ? err.message
        : err.status === 400 || !err.status && !(err instanceof TypeError)
          ? "That recovery phrase could not open Action Items. Check it and try again."
          : "Could not open Action Items. Try again.";
    } finally {
      if (attempt === unlockAttempt) $("recover-submit").disabled = $("other-unlock").disabled = false;
    }
  });
  function boot() {
    if (lifetime.signal.aborted) return;
    booting ??= startReview().finally(() => { booting = null; });
    return booting;
  }
  async function startReview() {
    const attempt = unlockAttempt;
    try {
      const session = await startupRequest("/review/session", MANAGED);
      if (attempt !== unlockAttempt) return;
      summariesAvailable = session.workspace === true;
      workspace = summariesAvailable && !session.sample;
      training = workspace ? session.training : null;
      ui.sample = session.sample === true;
      ui.sampleAsOf = ui.sample ? session.asOf : null;
      ui.managed = session.managed === true;
      indexedSeed = session.indexedFollowUpSeed ?? "";
      if (ui.managed) {
        if (!session.hasReviewAccess) return lock("", "no-mailbox");
        if (account?.id === session.account.id && ui.token &&
            (unlockedVault || !$("vault").hidden || !session.hasPrivateAccess)) return;
        if (ui.token) lock();
        account = session.account;
        if (session.hasPrivateAccess) return beginReview(MANAGED);
        ui.token = MANAGED;
        return loadReview();
      }
      if ((ui.sample || session.workspace === true) && /^review_[a-f0-9]{64}$/.test(session.credential ?? ""))
        return beginReview(session.credential);
      lock();
    } catch (err) {
      if (attempt !== unlockAttempt) return;
      if (err.status === 401) {
        ui.managed = true;
        return lock();
      }
      if (!ui.token) lock("Could not reach the dashboard.", "unavailable");
    }
  }
  paintHeader();
  boot();
  return {
    setTraining,
    refreshMailboxNames,
    closeDialog: () => $("details").close(),
    dispose() {
      lifetime.abort();
      clearInterval(recheck);
      signOutChannel?.close();
      lock();
    },
  };
}

if (document.getElementById("workbench")) mountReview(document);
