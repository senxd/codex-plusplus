const MODEL_ID = "deepseek/deepseek-v4-flash";
const MODEL_DISPLAY_NAME = "DeepSeek V4 Flash";
const PRO_MODEL_ID = "deepseek/deepseek-v4-pro";
const PRO_MODEL_DISPLAY_NAME = "DeepSeek V4 Pro";
const PROVIDER_ID = "openrouter";
const PROVIDER_NAME = "OpenRouter";
const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const OPENROUTER_ENV_KEY = "OPENROUTER_API_KEY";
const KEYCHAIN_SERVICE = "codex-openrouter";
const OPENROUTER_HTTP_HEADERS =
  '{ "HTTP-Referer" = "https://chatgpt.com/codex", "X-Title" = "Codex Desktop" }';

function createModelEntry(id, displayName, description) {
  return Object.freeze({
    id,
    model: id,
    displayName,
    description,
    hidden: false,
    upgrade: null,
    upgradeInfo: null,
    availabilityNux: null,
    inputModalities: ["text"],
    supportsPersonality: false,
    additionalSpeedTiers: [],
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: [
      { reasoningEffort: "minimal", description: "minimal effort" },
      { reasoningEffort: "low", description: "low effort" },
      { reasoningEffort: "medium", description: "medium effort" },
      { reasoningEffort: "high", description: "high effort" },
      { reasoningEffort: "xhigh", description: "extra high effort" }
    ],
    isDefault: false
  });
}

const MODEL_ENTRY = createModelEntry(
  MODEL_ID,
  MODEL_DISPLAY_NAME,
  "DeepSeek V4 Flash routed through OpenRouter."
);
const PRO_MODEL_ENTRY = createModelEntry(
  PRO_MODEL_ID,
  PRO_MODEL_DISPLAY_NAME,
  "DeepSeek V4 Pro routed through OpenRouter."
);
const MODEL_ENTRIES = Object.freeze([MODEL_ENTRY, PRO_MODEL_ENTRY]);
const MODEL_IDS = Object.freeze(MODEL_ENTRIES.map((model) => model.model));

const MODEL_ID_SET = new Set(MODEL_IDS);

let removeWindowCreatedListener = null;
let watchedWebContents = new Map();
let removeProtocolPatch = null;

module.exports = {
  start(api) {
    if (api.process === "renderer") {
      const state = installPageHook({
        modelIds: MODEL_IDS,
        providerId: PROVIDER_ID,
        modelEntries: MODEL_ENTRIES
      });
      api.log.info("OpenRouter renderer routing hook installed", {
        bridgeWrapped: !!state.bridgeWrapped,
        eventFallback: !!state.eventFallback
      });
      return;
    }

    if (api.process !== "main") return;

    const keyResult = ensureOpenRouterEnvFromKeychain();
    if (keyResult.loaded) {
      api.log.info("OpenRouter API key loaded from macOS Keychain");
    } else if (keyResult.present) {
      api.log.info("OpenRouter API key already present in process environment");
    } else if (keyResult.error) {
      api.log.warn("OpenRouter API key unavailable", keyResult.error);
    } else {
      api.log.warn(`OpenRouter API key unavailable: set ${OPENROUTER_ENV_KEY} or add a ${KEYCHAIN_SERVICE} Keychain item`);
    }

    const configResult = ensureOpenRouterConfig();
    if (configResult.changed) {
      api.log.info("OpenRouter provider added to Codex config", configResult.configPath);
    } else {
      api.log.info("OpenRouter provider already configured", configResult.configPath);
    }

    const electron = require("electron");
    installProtocolPatch(electron, api);
    installIntoExistingWebContents(electron, api);
    installWindowCreationHook(electron, api);
  },

  stop() {
    if (typeof removeProtocolPatch === "function") {
      removeProtocolPatch();
      removeProtocolPatch = null;
    }
    if (typeof removeWindowCreatedListener === "function") {
      removeWindowCreatedListener();
      removeWindowCreatedListener = null;
    }
    for (const [wc, listeners] of watchedWebContents) {
      try { wc.removeListener("dom-ready", listeners.inject); } catch {}
      try { wc.removeListener("did-finish-load", listeners.inject); } catch {}
      try { wc.removeListener("destroyed", listeners.destroyed); } catch {}
    }
    watchedWebContents = new Map();

    try {
      const electron = require("electron");
      for (const wc of electron.webContents.getAllWebContents()) {
        if (!wc.isDestroyed()) {
          wc.executeJavaScript(stopHookSource(), true).catch(() => {});
        }
      }
    } catch {}
  },

  __test: {
    MODEL_ENTRY,
    PRO_MODEL_ENTRY,
    MODEL_ENTRIES,
    ensureOpenRouterConfigText,
    ensureOpenRouterEnvFromKeychain,
    patchOutgoingMessage,
    patchIncomingMessage,
    patchRendererSource,
    pageHookSource
  }
};

function ensureOpenRouterEnvFromKeychain(env = process.env, execFileSync = null) {
  if (env[OPENROUTER_ENV_KEY]) return { present: true, loaded: false };
  const run = execFileSync ?? require("node:child_process").execFileSync;
  try {
    const key = String(run("/usr/bin/security", [
      "find-generic-password",
      "-s", KEYCHAIN_SERVICE,
      "-a", OPENROUTER_ENV_KEY,
      "-w"
    ], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"]
    })).trim();
    if (!key) return { present: false, loaded: false };
    env[OPENROUTER_ENV_KEY] = key;
    return { present: true, loaded: true };
  } catch (error) {
    return {
      present: false,
      loaded: false,
      error: error?.message || String(error)
    };
  }
}

function installProtocolPatch(electron, api) {
  if (removeProtocolPatch) return;
  const { protocol } = electron;
  const originalHandle = protocol.handle;

  const openRouterProtocolHandle = function openRouterProtocolHandle(scheme, handler) {
    if (scheme !== "app" || typeof handler !== "function") {
      return originalHandle.apply(this, arguments);
    }

    const wrappedHandler = async (request) => {
      const response = await handler(request);
      const bundle = rendererBundleForUrl(request?.url);
      if (!bundle) return response;

      let originalText = null;
      try {
        originalText = await response.text();
        const result = patchRendererSource(originalText, bundle);
        if (result.changed) {
          api.log.info("OpenRouter renderer bundle patched", {
            bundle,
            asset: basenameForUrl(request?.url),
            beforeBytes: originalText.length,
            afterBytes: result.text.length
          });
        }
        const headers = new Headers(response.headers);
        headers.delete("content-length");
        headers.set("content-type", "text/javascript; charset=utf-8");
        return new Response(result.text, {
          status: response.status,
          statusText: response.statusText,
          headers
        });
      } catch (error) {
        api.log.warn("OpenRouter renderer bundle patch failed", {
          bundle,
          asset: basenameForUrl(request?.url),
          error: error?.stack || error?.message || String(error)
        });
        if (originalText != null) {
          const headers = new Headers(response.headers);
          headers.delete("content-length");
          return new Response(originalText, {
            status: response.status,
            statusText: response.statusText,
            headers
          });
        }
        return response;
      }
    };

    return originalHandle.call(this, scheme, wrappedHandler);
  };

  protocol.handle = openRouterProtocolHandle;
  removeProtocolPatch = () => {
    try {
      if (protocol.handle === openRouterProtocolHandle) {
        protocol.handle = originalHandle;
      }
    } catch {}
  };
}

function installWindowCreationHook(electron, api) {
  if (removeWindowCreatedListener) return;
  const { app } = electron;
  const onCreated = (_event, window) => {
    watchWebContents(window.webContents, api);
  };
  app.on("browser-window-created", onCreated);
  removeWindowCreatedListener = () => app.removeListener("browser-window-created", onCreated);
}

function installIntoExistingWebContents(electron, api) {
  for (const wc of electron.webContents.getAllWebContents()) {
    watchWebContents(wc, api);
  }
}

function watchWebContents(wc, api) {
  if (!wc || wc.isDestroyed() || watchedWebContents.has(wc)) return;
  const inject = () => injectIntoWebContents(wc, api);
  const destroyed = () => watchedWebContents.delete(wc);
  watchedWebContents.set(wc, { inject, destroyed });
  wc.on("dom-ready", inject);
  wc.on("did-finish-load", inject);
  wc.once("destroyed", destroyed);
  inject();
}

function injectIntoWebContents(wc, api) {
  if (!wc || wc.isDestroyed()) return;
  wc.executeJavaScript(pageHookSource(), true).catch((error) => {
    api.log.warn("OpenRouter routing hook injection failed", String(error?.message ?? error));
  });
}

function ensureOpenRouterConfig() {
  const fs = require("node:fs");
  const path = require("node:path");
  const os = require("node:os");
  const codexDir = path.join(os.homedir(), ".codex");
  const configPath = path.join(codexDir, "config.toml");
  fs.mkdirSync(codexDir, { recursive: true });
  const before = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : "";
  const after = ensureOpenRouterConfigText(before);
  if (after !== before) {
    fs.writeFileSync(configPath, after, "utf8");
    return { changed: true, configPath };
  }
  return { changed: false, configPath };
}

function ensureOpenRouterConfigText(input) {
  const normalized = typeof input === "string" ? input : "";
  const sectionMatch = normalized.match(/^\s*\[model_providers\.openrouter\]\s*$/m);
  if (!sectionMatch || sectionMatch.index == null) {
    const prefix = normalized.length > 0 && !normalized.endsWith("\n") ? "\n\n" : normalized.endsWith("\n\n") || normalized.length === 0 ? "" : "\n";
    return `${normalized}${prefix}${openRouterProviderBlock()}`;
  }

  const sectionStart = sectionMatch.index;
  const afterHeaderStart = sectionStart + sectionMatch[0].length;
  const rest = normalized.slice(afterHeaderStart);
  const nextSection = rest.match(/\n\s*\[[^\]]+\]\s*(?:\n|$)/);
  const sectionEnd = nextSection && nextSection.index != null
    ? afterHeaderStart + nextSection.index
    : normalized.length;
  const beforeSection = normalized.slice(0, sectionStart);
  const section = normalized.slice(sectionStart, sectionEnd);
  const afterSection = normalized.slice(sectionEnd);
  const updatedSection = upsertTomlKeys(section, {
    name: quoted(PROVIDER_NAME),
    base_url: quoted(OPENROUTER_BASE_URL),
    env_key: quoted(OPENROUTER_ENV_KEY),
    wire_api: quoted("responses")
  });
  const withHeaders = /^\s*http_headers\s*=.*$/m.test(updatedSection)
    ? updatedSection
    : appendTomlKey(updatedSection, "http_headers", OPENROUTER_HTTP_HEADERS);
  return `${beforeSection}${withHeaders}${afterSection}`;
}

function openRouterProviderBlock() {
  return [
    "[model_providers.openrouter]",
    `name = ${quoted(PROVIDER_NAME)}`,
    `base_url = ${quoted(OPENROUTER_BASE_URL)}`,
    `env_key = ${quoted(OPENROUTER_ENV_KEY)}`,
    'wire_api = "responses"',
    `http_headers = ${OPENROUTER_HTTP_HEADERS}`,
    ""
  ].join("\n");
}

function upsertTomlKeys(section, values) {
  let next = section;
  for (const [key, value] of Object.entries(values)) {
    const line = `${key} = ${value}`;
    const pattern = new RegExp(`^\\s*${escapeRegExp(key)}\\s*=.*$`, "m");
    next = pattern.test(next) ? next.replace(pattern, line) : appendTomlKey(next, key, value);
  }
  return next;
}

function appendTomlKey(section, key, value) {
  const needsNewline = section.length > 0 && !section.endsWith("\n");
  return `${section}${needsNewline ? "\n" : ""}${key} = ${value}\n`;
}

function quoted(value) {
  return JSON.stringify(value);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function patchRendererSource(source, bundle) {
  if (bundle === "model-queries") return patchModelQueriesSource(source);
  if (bundle === "app-server-manager-signals") return patchAppServerManagerSignalsSource(source);
  if (bundle === "composer") return patchComposerSource(source);
  return { text: source, changed: false };
}

function patchModelQueriesSource(source) {
  const needle = "let i=[],a=new Set(e),o=null;return r.forEach";
  if (!source.includes(needle)) return { text: source, changed: false };
  const modelEntries = JSON.stringify(MODEL_ENTRIES);
  const modelIds = JSON.stringify(MODEL_IDS);
  const replacement =
    `let i=[],a=new Set(e),o=null;` +
    `${modelIds}.forEach(e=>a.add(e)),` +
    `${modelEntries}.forEach(e=>{r.some(t=>t?.model===e.model||t?.id===e.id)||(r=[...r,e])});` +
    `return r.forEach`;
  const text = source.replace(needle, replacement);
  return { text, changed: text !== source };
}

function patchAppServerManagerSignalsSource(source) {
  const needle = "createRequest(e,t,n){let r=P(),i=n?.timeoutMs??0";
  if (!source.includes(needle)) return { text: source, changed: false };
  const modelIds = JSON.stringify(MODEL_IDS);
  const providerId = quoted(PROVIDER_ID);
  const requestPatch =
    `createRequest(e,t,n){t=(()=>{try{` +
    `const n=new Set(${modelIds}),r=${providerId};` +
    `if((e===\`thread/start\`||e===\`thread/resume\`)&&(n.has(t?.model)||n.has(t?.config?.model)))return{...t,modelProvider:r};` +
    `if(e===\`config/batchWrite\`&&Array.isArray(t?.edits)){let e=[...t.edits];` +
    `for(let i of t.edits)if(typeof i?.keyPath===\`string\`&&/(^|\\.)model$/.test(i.keyPath)){` +
    `let t=i.keyPath.replace(/model$/,\`model_provider\`),o=n.has(i?.value)?r:\`openai\`,s=e.find(e=>e?.keyPath===t);` +
    `s?(s.value=o,s.mergeStrategy=s.mergeStrategy??i.mergeStrategy??\`upsert\`):e.push({keyPath:t,value:o,mergeStrategy:i.mergeStrategy??\`upsert\`})}` +
    `return{...t,edits:e}}` +
    `}catch{}return t})();let r=P(),i=n?.timeoutMs??0`;
  const text = source.replace(needle, requestPatch);
  return { text, changed: text !== source };
}

function patchComposerSource(source) {
  let text = source;
  let changed = false;
  const featuredNeedle = "var FR=[`gpt-5.5`,`gpt-5.4`];";
  if (text.includes(featuredNeedle)) {
    text = text.replace(featuredNeedle, `var FR=[\`gpt-5.5\`,\`gpt-5.4\`,${MODEL_IDS.map(quoted).join(",")}];`);
    changed = true;
  }
  const needle = "function IR(e,t){let n=new Map(e.map(e=>[e.model,e])),r=new Set(t);return{featuredModels:t.flatMap(e=>{let t=n.get(e);return t==null?[]:[t]}),otherModels:e.filter(e=>!r.has(e.model))}}";
  if (!text.includes(needle)) return { text, changed };
  const modelEntries = JSON.stringify(MODEL_ENTRIES);
  const replacement =
    `function IR(e,t){` +
    `${modelEntries}.forEach(t=>{e.some(e=>e?.model===t.model||e?.id===t.id)||(e=[...e,t])});` +
    `let n=new Map(e.map(e=>[e.model,e])),r=new Set(t);` +
    `return{featuredModels:t.flatMap(e=>{let t=n.get(e);return t==null?[]:[t]}),otherModels:e.filter(e=>!r.has(e.model))}}`;
  text = text.replace(needle, replacement);
  return { text, changed: true };
}

function rendererBundleForUrl(rawUrl) {
  const basename = basenameForUrl(rawUrl);
  if (!basename) return null;
  if (/^model-queries-[A-Za-z0-9_-]+\.js$/.test(basename)) return "model-queries";
  if (/^app-server-manager-signals-[A-Za-z0-9_-]+\.js$/.test(basename)) return "app-server-manager-signals";
  if (/^composer-[A-Za-z0-9_-]+\.js$/.test(basename)) return "composer";
  return null;
}

function basenameForUrl(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  try {
    const pathname = new URL(rawUrl).pathname;
    return pathname.slice(pathname.lastIndexOf("/") + 1);
  } catch {
    return null;
  }
}

function pageHookSource() {
  return `(() => {
const patchOutgoingMessage = ${patchOutgoingMessage.toString()};
const shouldRouteRequest = ${shouldRouteRequest.toString()};
const withModelProviderConfigEdits = ${withModelProviderConfigEdits.toString()};
const patchIncomingMessage = ${patchIncomingMessage.toString()};
const modelIdSet = ${modelIdSet.toString()};
const addOpenRouterModelToListResult = ${addOpenRouterModelToListResult.toString()};
const state = (${installPageHook.toString()})(${JSON.stringify({
  modelIds: MODEL_IDS,
  providerId: PROVIDER_ID,
  modelEntries: MODEL_ENTRIES
})});
return {
  installed: !!state?.installed,
  bridgeWrapped: !!state?.bridgeWrapped,
  eventFallback: !!state?.eventFallback
};
})();`;
}

function stopHookSource() {
  return `(() => { try { window.__codexppOpenRouterRoutingStop?.(); } catch {} })();`;
}

function installPageHook(config) {
  const STATE_KEY = "__codexppOpenRouterRouting";
  const STOP_KEY = "__codexppOpenRouterRoutingStop";

  if (window[STATE_KEY]?.installed) {
    window[STATE_KEY].config = config;
    return window[STATE_KEY];
  }

  const state = {
    installed: true,
    config,
    requests: new Map(),
    bridge: window.electronBridge ?? null,
    originalBridgeDescriptor: Object.getOwnPropertyDescriptor(window, "electronBridge"),
    originalSendMessageFromView: window.electronBridge?.sendMessageFromView ?? null,
    bridgeWrapped: false,
    eventFallback: false
  };
  window[STATE_KEY] = state;

  function patchOutgoing(message) {
    return patchOutgoingMessage(message, state.config, state.requests);
  }

  function patchIncoming(event) {
    try {
      patchIncomingMessage(event?.data, state.config, state.requests);
    } catch {}
  }

  function patchOutgoingEvent(event) {
    try {
      if (event?.detail) patchOutgoing(event.detail);
    } catch {}
  }

  function installBridgeWrapper() {
    const bridge = window.electronBridge;
    if (!bridge || typeof bridge.sendMessageFromView !== "function") return false;
    if (bridge.__codexppOpenRouterRoutingWrapped) return true;

    const original = bridge.sendMessageFromView.bind(bridge);
    const wrapped = function sendMessageFromViewWithOpenRouterRouting(message) {
      return original(patchOutgoing(message));
    };
    try {
      Object.defineProperty(wrapped, "__codexppOriginal", { value: bridge.sendMessageFromView });
    } catch {}

    try {
      bridge.sendMessageFromView = wrapped;
      bridge.__codexppOpenRouterRoutingWrapped = true;
      state.bridgeWrapped = true;
      state.restore = () => {
        try { bridge.sendMessageFromView = state.originalSendMessageFromView; } catch {}
      };
      return true;
    } catch {}

    try {
      const proxy = new Proxy(bridge, {
        get(target, prop, receiver) {
          if (prop === "sendMessageFromView") return wrapped;
          if (prop === "__codexppOpenRouterRoutingWrapped") return true;
          return Reflect.get(target, prop, receiver);
        }
      });
      Object.defineProperty(window, "electronBridge", {
        configurable: true,
        enumerable: true,
        value: proxy
      });
      state.bridgeWrapped = true;
      state.restore = () => {
        try {
          if (state.originalBridgeDescriptor) {
            Object.defineProperty(window, "electronBridge", state.originalBridgeDescriptor);
          } else {
            window.electronBridge = state.bridge;
          }
        } catch {}
      };
      return true;
    } catch {
      return false;
    }
  }

  window.addEventListener("message", patchIncoming, true);
  window.addEventListener("codex-message-from-view", patchOutgoingEvent, true);
  state.eventFallback = true;
  installBridgeWrapper();

  window[STOP_KEY] = () => {
    window.removeEventListener("message", patchIncoming, true);
    window.removeEventListener("codex-message-from-view", patchOutgoingEvent, true);
    try { state.restore?.(); } catch {}
    delete window[STOP_KEY];
    delete window[STATE_KEY];
  };

  return state;
}

function patchOutgoingMessage(message, config = {}, requests = new Map()) {
  if (!message || typeof message !== "object") return message;
  const request = message.request;
  if (!request || typeof request !== "object") return message;

  if (request.id != null && typeof request.method === "string") {
    requests.set(String(request.id), request.method);
  }

  if (
    (message.type === "mcp-request" || message.type === "thread-prewarm-start") &&
    shouldRouteRequest(request, config)
  ) {
    request.params = {
      ...(request.params && typeof request.params === "object" ? request.params : {}),
      modelProvider: config.providerId
    };
  }

  if (
    message.type === "mcp-request" &&
    request.method === "config/batchWrite" &&
    request.params &&
    typeof request.params === "object" &&
    Array.isArray(request.params.edits)
  ) {
    request.params.edits = withModelProviderConfigEdits(
      request.params.edits,
      config.modelIds ?? (config.modelId ? [config.modelId] : []),
      config.providerId
    );
  }

  return message;
}

function shouldRouteRequest(request, config) {
  if (!request || typeof request !== "object") return false;
  if (request.method !== "thread/start" && request.method !== "thread/resume") return false;
  const params = request.params && typeof request.params === "object" ? request.params : {};
  const ids = modelIdSet(config.modelIds ?? (config.modelId ? [config.modelId] : []));
  return ids.has(params.model) || ids.has(params.config?.model);
}

function withModelProviderConfigEdits(edits, modelIds, providerId) {
  const next = edits.slice();
  const ids = modelIdSet(modelIds);
  for (const edit of edits) {
    if (!edit || typeof edit !== "object") continue;
    if (typeof edit.keyPath !== "string") continue;
    if (!/(^|\.)model$/.test(edit.keyPath)) continue;
    const providerKeyPath = edit.keyPath.replace(/model$/, "model_provider");
    const providerValue = ids.has(edit.value) ? providerId : "openai";
    const existing = next.find((candidate) => {
      return candidate &&
        typeof candidate === "object" &&
        candidate.keyPath === providerKeyPath;
    });
    if (existing) {
      existing.value = providerValue;
      existing.mergeStrategy = existing.mergeStrategy ?? edit.mergeStrategy ?? "upsert";
    } else {
      next.push({
        keyPath: providerKeyPath,
        value: providerValue,
        mergeStrategy: edit.mergeStrategy ?? "upsert"
      });
    }
  }
  return next;
}

function patchIncomingMessage(message, config = {}, requests = new Map()) {
  if (!message || typeof message !== "object") return message;
  if (message.type !== "mcp-response" || !message.message) return message;
  const response = message.message;
  const requestId = response.id == null ? null : String(response.id);
  const method = requestId == null ? null : requests.get(requestId);
  if (method !== "list-models-for-host" && method !== "model/list") return message;
  if (requestId != null) requests.delete(requestId);
  if (response.result) {
    addOpenRouterModelToListResult(response.result, config.modelEntries ?? (config.modelEntry ? [config.modelEntry] : []));
  }
  return message;
}

function modelIdSet(modelIds) {
  return new Set(Array.isArray(modelIds) ? modelIds : []);
}

function addOpenRouterModelToListResult(result, modelEntries) {
  if (!result || typeof result !== "object" || !Array.isArray(result.data)) return result;
  const entries = Array.isArray(modelEntries) ? modelEntries : [];
  for (const modelEntry of entries) {
    if (!modelEntry || typeof modelEntry !== "object") continue;
    if (result.data.some((model) => model?.model === modelEntry.model || model?.id === modelEntry.id)) {
      continue;
    }
    result.data = [...result.data, { ...modelEntry }];
  }
  return result;
}
