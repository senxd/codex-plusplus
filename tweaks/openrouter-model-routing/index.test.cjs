const assert = require("node:assert/strict");
const test = require("node:test");
const vm = require("node:vm");
const tweak = require("./index.cjs").__test;

test("adds the OpenRouter provider block when config is empty", () => {
  const config = tweak.ensureOpenRouterConfigText("");
  assert.match(config, /\[model_providers\.openrouter\]/);
  assert.match(config, /base_url = "https:\/\/openrouter\.ai\/api\/v1"/);
  assert.match(config, /env_key = "OPENROUTER_API_KEY"/);
  assert.match(config, /wire_api = "responses"/);
});

test("repairs an existing OpenRouter provider without duplicating the section", () => {
  const config = tweak.ensureOpenRouterConfigText([
    "model = \"gpt-5.4\"",
    "",
    "[model_providers.openrouter]",
    "name = \"Old\"",
    "base_url = \"https://example.invalid\"",
    "env_key = \"OLD_KEY\"",
    "wire_api = \"responses\"",
    "",
    "[profiles.dev]",
    "model = \"gpt-5.4\"",
    ""
  ].join("\n"));

  assert.equal((config.match(/\[model_providers\.openrouter\]/g) ?? []).length, 1);
  assert.match(config, /name = "OpenRouter"/);
  assert.match(config, /base_url = "https:\/\/openrouter\.ai\/api\/v1"/);
  assert.match(config, /env_key = "OPENROUTER_API_KEY"/);
  assert.match(config, /\[profiles\.dev\]/);
});

test("keeps OpenRouter as the saved provider for DeepSeek", () => {
  const config = tweak.ensureOpenRouterConfigText([
    "model = \"deepseek/deepseek-v4-flash\"",
    "model_provider = \"openrouter\"",
    "",
    "[profiles.dev]",
    "model = \"deepseek/deepseek-v4-pro\"",
    "model_provider = \"openrouter\"",
    ""
  ].join("\n"));

  assert.match(config, /^model_provider = "openrouter"$/m);
  assert.match(config, /^\[profiles\.dev\]\nmodel = "deepseek\/deepseek-v4-pro"\nmodel_provider = "openrouter"$/m);
  assert.match(config, /\[model_providers\.openrouter\]/);
});

test("loads OpenRouter API key from Keychain when env is missing", () => {
  const env = {};
  const result = tweak.ensureOpenRouterEnvFromKeychain(env, (_command, args) => {
    assert.deepEqual(args, [
      "find-generic-password",
      "-s", "codex-openrouter",
      "-a", "OPENROUTER_API_KEY",
      "-w"
    ]);
    return "key-from-keychain\n";
  });

  assert.deepEqual(result, { present: true, loaded: true });
  assert.equal(env.OPENROUTER_API_KEY, "key-from-keychain");
});

test("does not query Keychain when OpenRouter API key env is already present", () => {
  const env = { OPENROUTER_API_KEY: "existing" };
  const result = tweak.ensureOpenRouterEnvFromKeychain(env, () => {
    throw new Error("should not query Keychain");
  });

  assert.deepEqual(result, { present: true, loaded: false });
  assert.equal(env.OPENROUTER_API_KEY, "existing");
});

test("routes only the DeepSeek OpenRouter model on thread start", () => {
  const requests = new Map();
  const message = {
    type: "mcp-request",
    request: {
      id: "1",
      method: "thread/start",
      params: { model: "deepseek/deepseek-v4-flash" }
    }
  };

  tweak.patchOutgoingMessage(message, {
    modelIds: ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"],
    providerId: "openrouter"
  }, requests);

  assert.equal(message.request.params.modelProvider, "openrouter");
  assert.equal(requests.get("1"), "thread/start");
});

test("routes DeepSeek V4 Pro on thread start", () => {
  const message = {
    type: "mcp-request",
    request: {
      id: "1",
      method: "thread/start",
      params: { model: "deepseek/deepseek-v4-pro" }
    }
  };

  tweak.patchOutgoingMessage(message, {
    modelIds: ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"],
    providerId: "openrouter"
  }, new Map());

  assert.equal(message.request.params.modelProvider, "openrouter");
});

test("does not route OpenAI models", () => {
  const message = {
    type: "mcp-request",
    request: {
      id: "1",
      method: "thread/start",
      params: { model: "gpt-5.4" }
    }
  };

  tweak.patchOutgoingMessage(message, {
    modelIds: ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"],
    providerId: "openrouter"
  }, new Map());

  assert.equal(message.request.params.modelProvider, undefined);
});

test("adds OpenRouter provider when Codex saves the DeepSeek model setting", () => {
  const message = {
    type: "mcp-request",
    request: {
      id: "1",
      method: "config/batchWrite",
      params: {
        edits: [
          { keyPath: "profiles.dev.model", value: "deepseek/deepseek-v4-flash", mergeStrategy: "upsert" },
          { keyPath: "profiles.dev.model_reasoning_effort", value: "medium", mergeStrategy: "upsert" }
        ]
      }
    }
  };

  tweak.patchOutgoingMessage(message, {
    modelIds: ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"],
    providerId: "openrouter"
  }, new Map());

  assert.deepEqual(message.request.params.edits.at(-1), {
    keyPath: "profiles.dev.model_provider",
    value: "openrouter",
    mergeStrategy: "upsert"
  });
});

test("restores openai provider when Codex saves a non-OpenRouter model setting", () => {
  const message = {
    type: "mcp-request",
    request: {
      id: "1",
      method: "config/batchWrite",
      params: {
        edits: [
          { keyPath: "model", value: "gpt-5.5", mergeStrategy: "upsert" }
        ]
      }
    }
  };

  tweak.patchOutgoingMessage(message, {
    modelIds: ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"],
    providerId: "openrouter"
  }, new Map());

  assert.deepEqual(message.request.params.edits.at(-1), {
    keyPath: "model_provider",
    value: "openai",
    mergeStrategy: "upsert"
  });
});

test("overwrites a stale OpenRouter provider edit for OpenAI models", () => {
  const message = {
    type: "mcp-request",
    request: {
      id: "1",
      method: "config/batchWrite",
      params: {
        edits: [
          { keyPath: "model", value: "gpt-5.5", mergeStrategy: "upsert" },
          { keyPath: "model_provider", value: "openrouter", mergeStrategy: "upsert" }
        ]
      }
    }
  };

  tweak.patchOutgoingMessage(message, {
    modelIds: ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4-pro"],
    providerId: "openrouter"
  }, new Map());

  assert.deepEqual(message.request.params.edits.at(-1), {
    keyPath: "model_provider",
    value: "openai",
    mergeStrategy: "upsert"
  });
});

test("adds DeepSeek to list-models responses once", () => {
  const requests = new Map([["abc", "list-models-for-host"]]);
  const message = {
    type: "mcp-response",
    message: {
      id: "abc",
      result: {
        data: [{ id: "gpt-5.4", model: "gpt-5.4" }]
      }
    }
  };

  tweak.patchIncomingMessage(message, {
    modelEntries: tweak.MODEL_ENTRIES
  }, requests);
  tweak.patchIncomingMessage(message, {
    modelEntries: tweak.MODEL_ENTRIES
  }, requests);

  assert.equal(message.message.result.data.filter((model) => model.model === "deepseek/deepseek-v4-flash").length, 1);
  assert.equal(message.message.result.data.filter((model) => model.model === "deepseek/deepseek-v4-pro").length, 1);
});

test("adds DeepSeek to Desktop model/list responses", () => {
  const requests = new Map([["models", "model/list"]]);
  const message = {
    type: "mcp-response",
    message: {
      id: "models",
      result: {
        data: [{ id: "gpt-5.5", model: "gpt-5.5" }],
        nextCursor: null
      }
    }
  };

  tweak.patchIncomingMessage(message, {
    modelEntries: tweak.MODEL_ENTRIES
  }, requests);

  assert.equal(
    message.message.result.data.some((model) => model.model === "deepseek/deepseek-v4-flash"),
    true
  );
  assert.equal(
    message.message.result.data.some((model) => model.model === "deepseek/deepseek-v4-pro"),
    true
  );
  assert.equal(message.message.result.nextCursor, null);
});

test("emits a page hook containing the DeepSeek model slugs", () => {
  assert.match(tweak.pageHookSource(), /deepseek\/deepseek-v4-flash/);
  assert.match(tweak.pageHookSource(), /deepseek\/deepseek-v4-pro/);
});

test("patches the model queries bundle to append DeepSeek models before filtering", () => {
  const source = "select:({data:r})=>{let i=[],a=new Set(e),o=null;return r.forEach(e=>{})}";
  const result = tweak.patchRendererSource(source, "model-queries");

  assert.equal(result.changed, true);
  assert.match(result.text, /deepseek\/deepseek-v4-flash/);
  assert.match(result.text, /deepseek\/deepseek-v4-pro/);
  assert.match(result.text, /\["deepseek\/deepseek-v4-flash","deepseek\/deepseek-v4-pro"\]\.forEach\(e=>a\.add\(e\)\)/);
});

test("patches app server requests to route DeepSeek to OpenRouter", () => {
  const source = "class X{createRequest(e,t,n){let r=P(),i=n?.timeoutMs??0;return {request:{id:r,method:e,params:t}}}}";
  const result = tweak.patchRendererSource(source, "app-server-manager-signals");

  assert.equal(result.changed, true);
  assert.match(result.text, /modelProvider:r/);
  assert.match(result.text, /model_provider/);
  assert.match(result.text, /openai/);
  assert.match(result.text, /deepseek\/deepseek-v4-flash/);
  assert.match(result.text, /deepseek\/deepseek-v4-pro/);
});

test("patches the composer model grouping to include DeepSeek models", () => {
  const source = "var FR=[`gpt-5.5`,`gpt-5.4`];function IR(e,t){let n=new Map(e.map(e=>[e.model,e])),r=new Set(t);return{featuredModels:t.flatMap(e=>{let t=n.get(e);return t==null?[]:[t]}),otherModels:e.filter(e=>!r.has(e.model))}}";
  const result = tweak.patchRendererSource(source, "composer");

  assert.equal(result.changed, true);
  assert.match(result.text, /DeepSeek V4 Flash/);
  assert.match(result.text, /DeepSeek V4 Pro/);
  assert.match(result.text, /var FR=\[`gpt-5\.5`,`gpt-5\.4`,"deepseek\/deepseek-v4-flash","deepseek\/deepseek-v4-pro"\]/);
  assert.match(result.text, /otherModels:e\.filter/);
});

test("page hook wraps electronBridge and patches model list responses", async () => {
  const sent = [];
  const listeners = new Map();
  const context = {
    window: {
      electronBridge: {
        sendMessageFromView(message) {
          sent.push(message);
          return Promise.resolve();
        }
      },
      addEventListener(type, listener) {
        listeners.set(type, listener);
      },
      removeEventListener(type) {
        listeners.delete(type);
      }
    },
    Proxy,
    Reflect,
    Object,
    Map,
    Promise
  };
  context.window.window = context.window;
  vm.createContext(context);
  vm.runInContext(tweak.pageHookSource(), context);

  await context.window.electronBridge.sendMessageFromView({
    type: "mcp-request",
    hostId: "local",
    request: {
      id: "models-1",
      method: "list-models-for-host",
      params: {}
    }
  });
  assert.equal(sent[0].request.method, "list-models-for-host");

  const event = {
    data: {
      type: "mcp-response",
      message: {
        id: "models-1",
        result: { data: [{ id: "gpt-5.4", model: "gpt-5.4" }] }
      }
    }
  };
  listeners.get("message")(event);

  assert.equal(
    event.data.message.result.data.some((model) => model.model === "deepseek/deepseek-v4-flash"),
    true
  );
  assert.equal(
    event.data.message.result.data.some((model) => model.model === "deepseek/deepseek-v4-pro"),
    true
  );
});

test("page hook records list-model requests from the event fallback", () => {
  const listeners = new Map();
  const context = {
    window: {
      electronBridge: null,
      addEventListener(type, listener) {
        listeners.set(type, listener);
      },
      removeEventListener(type) {
        listeners.delete(type);
      }
    },
    Proxy,
    Reflect,
    Object,
    Map,
    Promise
  };
  context.window.window = context.window;
  vm.createContext(context);
  vm.runInContext(tweak.pageHookSource(), context);

  listeners.get("codex-message-from-view")({
    detail: {
      type: "mcp-request",
      request: {
        id: "models-2",
        method: "list-models-for-host",
        params: {}
      }
    }
  });

  const event = {
    data: {
      type: "mcp-response",
      message: {
        id: "models-2",
        result: { data: [] }
      }
    }
  };
  listeners.get("message")(event);

  assert.equal(event.data.message.result.data[0].model, "deepseek/deepseek-v4-flash");
  assert.equal(event.data.message.result.data[1].model, "deepseek/deepseek-v4-pro");
});
