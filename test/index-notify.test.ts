/**
 * Plugin apply must publish catalog without Cordis inject on `settings`.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { apply, Config, PLUGIN_FORM_ENTRY_ID } from "../src/index.ts";

function cordisSettingsAccessError(): Error {
  return new Error('cannot get property "settings" without inject');
}

function cordisRootAccessError(): Error {
  return new Error('cannot get property "root" without inject');
}

function makeCtx(opts: {
  settings?: { describe: () => Array<{ ns: string; revision: number }> };
  getSettings?: () => unknown;
}) {
  const events: Array<{ entryId: string; revision: number }> = [];
  const ctx: Record<string, unknown> = {
    get settings() {
      throw cordisSettingsAccessError();
    },
    // Cordis 4.2 serves the root context as `ctx[Context.root]`; the old `ctx.root`
    // property is gone and reading it throws unless the plugin injects it.
    get root() {
      throw cordisRootAccessError();
    },
    emit(event: string, entryId: string, revision: number) {
      if (event === "settings/document-updated") events.push({ entryId, revision });
    },
    get(name: string) {
      if (name === "settings") {
        if (opts.getSettings) return opts.getSettings();
        return opts.settings;
      }
      return undefined;
    },
    llm: {
      registerConfigurableProviders() {},
      registerAdapter() {},
      registerModelDiscovery() {},
    },
    effect() {},
    on() {},
    fiber: {
      entry: { options: { id: PLUGIN_FORM_ENTRY_ID } },
    },
  };
  return { ctx: ctx as any, events };
}

function parsedConfig() {
  return Config({
    apiKeyEnv: "CURSOR_API_KEY",
    enabledModels: [],
    context: "max",
  }) as ReturnType<typeof Config>;
}

test("apply and notify do not throw when settings is not injected", () => {
  const { ctx } = makeCtx({});
  const config = parsedConfig();
  assert.doesNotThrow(() => apply(ctx, config));
});

test("settings/document-updated is emitted when get(settings) is undefined", () => {
  const { ctx, events } = makeCtx({ getSettings: () => undefined });
  const config = parsedConfig();
  apply(ctx, config);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.entryId, PLUGIN_FORM_ENTRY_ID);
  assert.equal(events[0]!.revision, 0);
});

test("settings/document-updated is emitted with describe() revision when settings service exists", () => {
  const revision = 42;
  const { ctx, events } = makeCtx({
    settings: {
      describe: () => [
        { ns: "other", revision: 1 },
        { ns: PLUGIN_FORM_ENTRY_ID, revision },
      ],
    },
  });
  const config = parsedConfig();
  apply(ctx, config);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.entryId, PLUGIN_FORM_ENTRY_ID);
  assert.equal(events[0]!.revision, revision);
});

test("direct settings and root property access would throw without ctx.get", () => {
  const { ctx } = makeCtx({});
  assert.throws(() => {
    void (ctx as any).settings;
  }, cordisSettingsAccessError());
  assert.throws(() => {
    void (ctx as any).root;
  }, cordisRootAccessError());
});
