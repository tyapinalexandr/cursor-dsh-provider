/**
 * Browser client behavior: secret presence, mutate ops, draft reset (no real key values in output).
 * Also verifies Desktop web-boot: one self-contained client.js, factory only sync-requires react.
 */
import "./react-act-env.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import React, { act } from "react";
import TestRenderer from "react-test-renderer";
import type { ReactTestInstance } from "react-test-renderer";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const clientJsPath = path.join(__dirname, "..", "client.js");

function createHostLikeRequire(): (spec: string) => unknown {
	return (spec: string) => {
		if (spec === "react") return React;
		throw new Error(
			`client-modules: require("${spec}") missed the module table — not a platform seed word, not a materialized module, and no registered package factory`,
		);
	};
}

/** Load `client.js` the way Desktop does (side effect registers with ModuleLoader), return factory exports. */
function loadClientModuleViaModuleLoader() {
	type LoadSpec = { id: string; factory: (requireFn: (spec: string) => unknown) => Record<string, unknown> };
	const loads: LoadSpec[] = [];
	const g = globalThis as unknown as {
		window?: { __ModuleLoader__: { load: (spec: LoadSpec) => void } };
	};
	const prevWindow = g.window;
	g.window = {
		__ModuleLoader__: {
			load(spec: LoadSpec) {
				loads.push(spec);
			},
		},
	};
	try {
		const code = fs.readFileSync(clientJsPath, "utf8");
		vm.runInThisContext(code, { filename: "client.js" });
		assert.equal(loads.length, 1);
		assert.equal(loads[0].id, "cursor-dsh-provider");
		const hostRequire = createHostLikeRequire();
		assert.throws(() => hostRequire("./client-logic.cjs"), /missed the module table/);
		const mod = loads[0].factory(hostRequire) as {
			secretPathIsSet: (snapshot: { secrets?: unknown }, want: string[]) => boolean;
			normalizeEnabledModels: (value: unknown) => string[];
			isEnabledModelsDraftNone: (enabledModels: readonly string[]) => boolean;
			enabledModelsDraftNone: () => string[];
			enabledModelsToCheckedSet: (catalogIds: readonly string[], enabledModels: readonly string[]) => Set<string>;
			enabledModelsConfigEqual: (left: readonly string[], right: readonly string[]) => boolean;
			toggleEnabledModels: (
				catalogIds: readonly string[],
				enabledModels: readonly string[],
				modelId: string,
				nextChecked: boolean,
			) => string[];
			selectAllEnabledModelsDraft: () => string[];
			clearAllEnabledModelsDraft: () => string[];
			enabledModelsFromSnapshot: (snapshot: { value?: unknown }) => string[];
			normalizeModelOptions: (value: unknown) => Record<string, { context?: string; fast?: boolean }>;
			modelOptionsFromSnapshot: (snapshot: { value?: unknown }) => Record<string, { context?: string; fast?: boolean }>;
			sameModelOptions: (
				left: Record<string, { context?: string; fast?: boolean }>,
				right: Record<string, { context?: string; fast?: boolean }>,
			) => boolean;
			sparseModelOptionsPayload: (
				draft: Record<string, { context?: string; fast?: boolean }>,
			) => Record<string, { context?: string; fast?: boolean }>;
			modelOptionsVisibleIds: (catalogIds: readonly string[], enabledModels: readonly string[]) => Set<string>;
			liveCatalogFromSnapshot: (snapshot: { value?: unknown }) => {
				rows: Array<{ id: string; name: string; contextTiers?: string[]; hasFast?: boolean }> | null;
				status: string;
			};
			makeConfigPage: (react: typeof React) => React.ComponentType<Record<string, unknown>>;
			en: Record<string, string>;
			ru: Record<string, string>;
			apply: unknown;
			inject: unknown;
		};
		assert.ok(typeof mod.apply === "function");
		assert.ok(Array.isArray(mod.inject));
		return mod;
	} finally {
		g.window = prevWindow;
	}
}

const clientMod = loadClientModuleViaModuleLoader();
const {
	secretPathIsSet,
	normalizeEnabledModels,
	isEnabledModelsDraftNone,
	enabledModelsDraftNone,
	enabledModelsToCheckedSet,
	enabledModelsConfigEqual,
	toggleEnabledModels,
	selectAllEnabledModelsDraft,
	clearAllEnabledModelsDraft,
	enabledModelsFromSnapshot,
	normalizeModelOptions,
	modelOptionsFromSnapshot,
	sameModelOptions,
	sparseModelOptionsPayload,
	modelOptionsVisibleIds,
	liveCatalogFromSnapshot,
	makeConfigPage,
	en: clientEn,
	en,
	ru,
} = clientMod;
const ConfigPage = makeConfigPage(React);

const API_KEY_PATH = ["apiKey"];

function findInput(root: TestRenderer.ReactTestRenderer): ReactTestInstance {
	const inputs = root.root.findAll(
		(node: ReactTestInstance) => node.type === "input" && node.props?.type === "password",
	);
	assert.equal(inputs.length, 1);
	return inputs[0];
}

function findSave(root: TestRenderer.ReactTestRenderer): ReactTestInstance {
	const buttons = root.root.findAll((node: ReactTestInstance) => node.type === "button" && node.props?.onClick);
	const save = buttons.find((b: ReactTestInstance) => {
		const label = b.props.children;
		return (
			label === "save" ||
			label === "saving" ||
			label === clientEn.save ||
			label === clientEn.saving
		);
	});
	assert.ok(save, "save button");
	return save;
}

function findRemove(root: TestRenderer.ReactTestRenderer): ReactTestInstance | undefined {
	try {
		return root.root.find(
			(node: ReactTestInstance) =>
				node.type === "button" &&
				(node.props.children === "removeKey" || node.props.children === clientEn.removeKey),
		);
	} catch {
		return undefined;
	}
}

async function renderConfig(
	props: Record<string, unknown>,
): Promise<TestRenderer.ReactTestRenderer> {
	let root!: TestRenderer.ReactTestRenderer;
	await act(() => {
		root = TestRenderer.create(React.createElement(ConfigPage, props));
	});
	return root;
}

test("Desktop ModuleLoader path: client.js self-contained; factory runs with host-like require", () => {
	// Exercises the same load path as the top-level module setup (invokes factory).
	loadClientModuleViaModuleLoader();
});

test("client exports.inject is web-boot deps only (no llm)", () => {
	const mod = loadClientModuleViaModuleLoader();
	assert.deepEqual(mod.inject, ["slots", "locale", "configForms"]);
	assert.ok(!mod.inject.includes("llm"));
});

function findStatusBadge(root: TestRenderer.ReactTestRenderer): ReactTestInstance {
	return root.root.find(
		(node: ReactTestInstance) =>
			typeof node.props?.role === "string" &&
			node.props.role === "status" &&
			Object.hasOwn(node.props, "children"),
	);
}

test("status badge: saved vs not saved in plugin settings copy", async () => {
	const t = (key: string) => (clientMod.en as Record<string, string>)[key] ?? key;
	const unsetForm = {
		getSnapshot: () => ({ status: "ready", writable: true, revision: 1, secrets: [] }),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	let root = await renderConfig({ form: unsetForm, t });
	let badge = findStatusBadge(root);
	assert.equal(badge.props.children, en.keyNotSavedInPlugin);
	assert.equal(
		root.root.find((n) => n.props?.["data-api-key-saved"] !== undefined).props["data-api-key-saved"],
		"false",
	);

	const setForm = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [{ path: API_KEY_PATH, set: true }],
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	root = await renderConfig({ form: setForm, t });
	badge = findStatusBadge(root);
	assert.equal(badge.props.children, en.keySavedInPlugin);
	assert.equal(
		root.root.find((n) => n.props?.["data-api-key-saved"] !== undefined).props["data-api-key-saved"],
		"true",
	);
});

test("localized status strings mention plugin settings explicitly", () => {
	assert.match(en.keySavedInPlugin, /plugin settings/i);
	assert.match(en.keyNotSavedInPlugin, /plugin settings/i);
	assert.match(ru.keySavedInPlugin, /настройках плагина/i);
	assert.match(ru.keyNotSavedInPlugin, /настройках плагина/i);
	assert.doesNotMatch(en.keySavedInPlugin, /CURSOR_API_KEY/i);
	assert.doesNotMatch(ru.keySavedInPlugin, /CURSOR_API_KEY/i);
});

test("secretPathIsSet: true only for path apiKey + set true", () => {
	assert.equal(secretPathIsSet({}, API_KEY_PATH), false);
	assert.equal(secretPathIsSet({ secrets: [] }, API_KEY_PATH), false);
	assert.equal(secretPathIsSet({ secrets: [{ path: ["other"], set: true }] }, API_KEY_PATH), false);
	assert.equal(secretPathIsSet({ secrets: [{ path: ["apiKey"], set: false }] }, API_KEY_PATH), false);
	assert.equal(secretPathIsSet({ secrets: [{ path: "apiKey", set: true }] }, API_KEY_PATH), true);
	assert.equal(secretPathIsSet({ secrets: [{ path: ["api", "Key"], set: true }] }, API_KEY_PATH), false);
});

test("mutate: set only when non-empty trimmed input", async () => {
	const calls: unknown[][] = [];
	let rev = 1;
	const form = {
		getSnapshot: () => ({ status: "ready", writable: true, revision: rev, secrets: [] }),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async (ops: unknown[]) => {
			calls.push(ops);
			return true;
		},
	};
	const root = await renderConfig({ form, t: (k: string) => k });
	await act(() => {
		findInput(root).props.onChange({ target: { value: "  \t" } });
	});
	await act(async () => {
		await findSave(root).props.onClick();
	});
	assert.deepEqual(calls, []);

	await act(() => {
		findInput(root).props.onChange({ target: { value: "  x  " } });
	});
	await act(async () => {
		await findSave(root).props.onClick();
	});
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], [{ op: "set", path: API_KEY_PATH, value: "x" }]);
});

test("mutate: removal sends unset for apiKey", async () => {
	let rev = 1;
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: rev,
			secrets: [{ path: API_KEY_PATH, set: true }],
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async (ops: unknown[]) => {
			assert.deepEqual(ops, [{ op: "unset", path: API_KEY_PATH }]);
			return true;
		},
	};
	const root = await renderConfig({ form, t: (k: string) => k });
	const remove = findRemove(root);
	assert.ok(remove);
	await act(() => {
		remove.props.onClick();
	});
	await act(async () => {
		await findSave(root).props.onClick();
	});
});

test("mutate: untouched key sends nothing", async () => {
	let called = false;
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [{ path: API_KEY_PATH, set: true }],
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => {
			called = true;
			return true;
		},
	};
	const root = await renderConfig({ form, t: (k: string) => k });
	await act(async () => {
		await findSave(root).props.onClick();
	});
	assert.equal(called, false);
});

function findFailureNotice(root: TestRenderer.ReactTestRenderer): ReactTestInstance {
	return root.root.find(
		(node: ReactTestInstance) =>
			typeof node.props?.role === "string" && node.props.role === "alert" && Object.hasOwn(node.props, "children"),
	);
}

test("rejected mutate shows failure notice and keeps key draft", async () => {
	const form = {
		getSnapshot: () => ({ status: "ready", writable: true, revision: 1, secrets: [] }),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => false,
	};
	const root = await renderConfig({ form, t: (k: string) => en[k] ?? k });
	await act(() => {
		findInput(root).props.onChange({ target: { value: "abc" } });
	});
	await act(async () => {
		await findSave(root).props.onClick();
	});
	assert.equal(findInput(root).props.value, "abc");
	assert.equal(findFailureNotice(root).props.children, en.failed);
});

test("rejected mutate keeps model and modelOptions drafts", async () => {
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [],
			value: {
				enabledModels: [],
				modelOptions: {},
				liveCatalogStatus: "ready",
				liveCatalog: [
					{ id: "claude", name: "Claude", contextTiers: ["200k", "1m"], hasFast: true },
					{ id: "m", name: "M" },
				],
			},
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => false,
	};
	const { root, wrap } = await renderModelsSection({ form, t: (k: string) => en[k] ?? k });
	const boxes = wrap.findAll((node: ReactTestInstance) => node.type === "input" && node.props?.type === "checkbox");
	const mBox = boxes.find((b) => {
		const row = b.parent?.parent;
		return row?.props?.["data-model-id"] === "m";
	});
	assert.ok(mBox);
	await act(() => {
		mBox!.props.onChange({ target: { checked: false } });
	});
	const claudeRow = wrap.find((n: ReactTestInstance) => n.props?.["data-model-id"] === "claude");
	const fastBox = claudeRow
		.find((n: ReactTestInstance) => n.type === "label" && n.props?.title === en.speedLabel)
		.find((n: ReactTestInstance) => n.type === "input" && n.props?.type === "checkbox");
	await act(() => {
		fastBox.props.onChange({ target: { checked: true } });
	});
	const saveButtons = root.root.findAll(
		(node: ReactTestInstance) => node.type === "button" && node.props?.onClick,
	);
	const save = saveButtons[saveButtons.length - 1];
	await act(async () => {
		await save.props.onClick();
	});
	assert.equal(findFailureNotice(root).props.children, en.failed);
	const boxesAfter = wrap.findAll((node: ReactTestInstance) => node.type === "input" && node.props?.type === "checkbox");
	const mBoxAfter = boxesAfter.find((b) => {
		const row = b.parent?.parent;
		return row?.props?.["data-model-id"] === "m";
	});
	assert.ok(mBoxAfter);
	assert.equal(mBoxAfter!.props.checked, false);
	const fastAfter = claudeRow
		.find((n: ReactTestInstance) => n.type === "label" && n.props?.title === en.speedLabel)
		.find((n: ReactTestInstance) => n.type === "input" && n.props?.type === "checkbox");
	assert.equal(fastAfter.props.checked, true);
});

test("mutate throw shows error message and keeps drafts", async () => {
	const form = {
		getSnapshot: () => ({ status: "ready", writable: true, revision: 1, secrets: [] }),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => {
			throw new Error("Config field 'modelOptions' is not volatile");
		},
	};
	const root = await renderConfig({ form, t: (k: string) => k });
	await act(() => {
		findInput(root).props.onChange({ target: { value: "keep-me" } });
	});
	await act(async () => {
		await findSave(root).props.onClick();
	});
	assert.equal(findInput(root).props.value, "keep-me");
	assert.equal(findFailureNotice(root).props.children, "Config field 'modelOptions' is not volatile");
});

test("enabledModels: empty allowlist means all models checked; toggle writes explicit list", () => {
	assert.deepEqual(normalizeEnabledModels([" m ", "", "x"]), ["m", "x"]);
	assert.deepEqual(enabledModelsFromSnapshot({ value: { enabledModels: ["a"] } }), ["a"]);
	const catalog = ["a", "b", "c"];
	assert.deepEqual(toggleEnabledModels(catalog, [], "b", false), ["a", "c"]);
	assert.deepEqual(toggleEnabledModels(catalog, ["a", "c"], "b", true), []);
	assert.deepEqual(selectAllEnabledModelsDraft(), []);
	assert.equal(enabledModelsToCheckedSet(catalog, []).size, 3);
	assert.equal(enabledModelsToCheckedSet(catalog, selectAllEnabledModelsDraft()).size, 3);
});

test("enabledModels draft none: clear-all, last uncheck, save rejection, reload unchanged", () => {
	const catalog = ["a", "b", "c"];
	const none = clearAllEnabledModelsDraft();
	assert.ok(isEnabledModelsDraftNone(none));
	assert.equal(enabledModelsToCheckedSet(catalog, none).size, 0);
	assert.deepEqual(toggleEnabledModels(catalog, ["a"], "a", false), enabledModelsDraftNone());
	assert.deepEqual(toggleEnabledModels(catalog, none, "b", true), ["b"]);
	assert.deepEqual(toggleEnabledModels(catalog, ["b"], "b", false), enabledModelsDraftNone());
	assert.equal(enabledModelsConfigEqual(none, []), false);
	assert.equal(enabledModelsConfigEqual([], []), true);
});

test("enabledModels UI: select-all, clear-all, save blocked when none checked", async () => {
	const calls: unknown[][] = [];
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [],
			value: {
				enabledModels: [],
				liveCatalogStatus: "ready",
				liveCatalog: [
					{ id: "m", name: "M" },
					{ id: "claude", name: "Claude" },
				],
			},
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async (ops: unknown[]) => {
			calls.push(ops);
			return true;
		},
	};
	const { root, wrap } = await renderModelsSection({ form, t: (k: string) => en[k] ?? k });
	const boxes = wrap.findAll((node: ReactTestInstance) => node.type === "input" && node.props?.type === "checkbox");
	assert.equal(boxes[0].props.checked, true);
	assert.equal(boxes[1].props.checked, true);
	const bulkButtons = wrap
		.findAll((node: ReactTestInstance) => node.type === "button" && node.props?.onClick)
		.filter((b: ReactTestInstance) => {
			const label = b.props.children;
			return label === en.modelsSelectAll || label === en.modelsClearAll;
		});
	assert.equal(bulkButtons.length, 2);
	await act(() => {
		bulkButtons.find((b: ReactTestInstance) => b.props.children === en.modelsSelectAll)!.props.onClick();
	});
	assert.equal(boxes[0].props.checked, true);
	assert.equal(boxes[1].props.checked, true);
	await act(() => {
		bulkButtons.find((b: ReactTestInstance) => b.props.children === en.modelsClearAll)!.props.onClick();
	});
	assert.equal(boxes[0].props.checked, false);
	assert.equal(boxes[1].props.checked, false);
	await act(async () => {
		await findSave(root).props.onClick();
	});
	assert.equal(calls.length, 0);
	assert.equal(findFailureNotice(root).props.children, en.modelsSaveNeedsOne);
	await act(() => {
		boxes[0].props.onChange({ target: { checked: true } });
	});
	assert.equal(boxes[0].props.checked, true);
	assert.equal(boxes[1].props.checked, false);
	await act(async () => {
		await findSave(root).props.onClick();
	});
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], [{ op: "set", path: ["enabledModels"], value: ["m"] }]);
	assert.ok(!calls[0].some((op: any) => op.path?.[0] === "enabledModels" && op.op === "unset"));
});

test("enabledModels UI: saved empty allowlist still shows all checked", async () => {
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [],
			value: {
				enabledModels: [],
				liveCatalogStatus: "ready",
				liveCatalog: [
					{ id: "m", name: "M" },
					{ id: "claude", name: "Claude" },
				],
			},
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	const { wrap } = await renderModelsSection({ form, t: (k: string) => k });
	const boxes = wrap.findAll((node: ReactTestInstance) => node.type === "input" && node.props?.type === "checkbox");
	assert.equal(boxes.length, 2);
	assert.equal(boxes[0].props.checked, true);
	assert.equal(boxes[1].props.checked, true);
});

async function renderModelsSection(props: Record<string, unknown>) {
	const root = await renderConfig(props);
	const wrap = root.root.find(
		(node: ReactTestInstance) => node.props?.["data-cursor-dsh-enabled-models"] !== undefined,
	);
	return { root, wrap };
}

test("enabledModels UI: checkboxes load unfiltered catalog and save enabledModels", async () => {
	const calls: unknown[][] = [];
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [],
			value: {
				enabledModels: [],
				liveCatalogStatus: "ready",
				liveCatalog: [
					{ id: "m", name: "M" },
					{ id: "claude", name: "Claude" },
				],
			},
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async (ops: unknown[]) => {
			calls.push(ops);
			return true;
		},
	};
	const { root, wrap } = await renderModelsSection({ form, t: (k: string) => k });
	const boxes = wrap.findAll((node: ReactTestInstance) => node.type === "input" && node.props?.type === "checkbox");
	assert.equal(boxes.length, 2);
	assert.equal(boxes[0].props.checked, true);
	await act(() => {
		boxes[0].props.onChange({ target: { checked: false } });
	});
	const saveButtons = root.root.findAll(
		(node: ReactTestInstance) => node.type === "button" && node.props?.onClick,
	);
	const save = saveButtons[saveButtons.length - 1];
	await act(async () => {
		await save.props.onClick();
	});
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0], [{ op: "set", path: ["enabledModels"], value: ["claude"] }]);
});

test("modelOptions: sparse normalize and visibility follows allowlist", () => {
	assert.deepEqual(normalizeModelOptions({ a: { context: "200k" }, b: { fast: true } }), {
		a: { context: "200k" },
		b: { fast: true },
	});
	assert.deepEqual(modelOptionsFromSnapshot({ value: { modelOptions: { m: { fast: true } } } }), { m: { fast: true } });
	assert.equal(sameModelOptions({ m: { fast: true } }, { m: { fast: true } }), true);
	assert.equal(sameModelOptions({ m: { fast: true } }, {}), false);
	assert.deepEqual(sparseModelOptionsPayload({ m: { context: "200k", fast: false } }), { m: { context: "200k" } });
	assert.deepEqual([...modelOptionsVisibleIds(["a", "b", "c"], [])], ["a", "b", "c"]);
	assert.deepEqual([...modelOptionsVisibleIds(["a", "b", "c"], ["b"])], ["b"]);
	assert.deepEqual([...modelOptionsVisibleIds(["a", "b", "c"], enabledModelsDraftNone())], []);
});

test("modelOptions UI: context select and fast toggle when discovery advertises them", async () => {
	const calls: unknown[][] = [];
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [],
			value: {
				enabledModels: [],
				modelOptions: {},
				liveCatalogStatus: "ready",
				liveCatalog: [
					{ id: "plain", name: "Plain" },
					{
						id: "claude",
						name: "Claude",
						contextTiers: ["200k", "1m"],
						hasFast: true,
					},
					{ id: "one-tier", name: "One", contextTiers: ["500k"], hasFast: false },
				],
			},
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async (ops: unknown[]) => {
			calls.push(ops);
			return true;
		},
	};
	const { root, wrap } = await renderModelsSection({ form, t: (k: string) => en[k] ?? k });
	const claudeRow = wrap.find((n: ReactTestInstance) => n.props?.["data-model-id"] === "claude");
	const selects = claudeRow.findAll((n: ReactTestInstance) => n.type === "select");
	assert.equal(selects.length, 1);
	const plainRow = wrap.find((n: ReactTestInstance) => n.props?.["data-model-id"] === "plain");
	assert.equal(plainRow.findAll((n: ReactTestInstance) => n.type === "select").length, 0);
	const oneRow = wrap.find((n: ReactTestInstance) => n.props?.["data-model-id"] === "one-tier");
	assert.equal(oneRow.findAll((n: ReactTestInstance) => n.type === "select").length, 0);
	const fastLabel = claudeRow.find(
		(n: ReactTestInstance) => n.type === "label" && n.props?.title === en.speedLabel,
	);
	const fastBox = fastLabel.find(
		(n: ReactTestInstance) => n.type === "input" && n.props?.type === "checkbox",
	);
	await act(() => {
		selects[0].props.onChange({ target: { value: "200k" } });
		fastBox.props.onChange({ target: { checked: true } });
	});
	const saveButtons = root.root.findAll(
		(node: ReactTestInstance) => node.type === "button" && node.props?.onClick,
	);
	const save = saveButtons[saveButtons.length - 1];
	await act(async () => {
		await save.props.onClick();
	});
	assert.equal(calls.length, 1);
	const modelOp = calls[0].find(
		(op: any) => Array.isArray(op.path) && op.path[0] === "modelOptions",
	);
	assert.deepEqual(modelOp, {
		op: "set",
		path: ["modelOptions"],
		value: { claude: { context: "200k", fast: true } },
	});
});

test("modelOptions UI: empty allowlist still shows controls for every catalog model", async () => {
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [],
			value: {
				enabledModels: [],
				liveCatalogStatus: "ready",
				liveCatalog: [
					{ id: "a", name: "A", contextTiers: ["200k", "1m"], hasFast: true },
					{ id: "b", name: "B", contextTiers: ["200k", "1m"], hasFast: true },
				],
			},
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	const { wrap } = await renderModelsSection({ form, t: (k: string) => k });
	assert.equal(wrap.findAll((n: ReactTestInstance) => n.type === "select").length, 2);
});

test("liveCatalogFromSnapshot drives catalog UI (no ctx.get llm path)", () => {
	const snap = liveCatalogFromSnapshot({
		value: {
			liveCatalogStatus: "ready",
			liveCatalog: [{ id: "composer", name: "Composer 2.5", hasFast: true }],
		},
	});
	assert.equal(snap.status, "ready");
	assert.deepEqual(snap.rows, [
		{ id: "composer", name: "Composer 2.5", contextTiers: [], hasFast: true },
	]);
});

test("models UI: empty ready catalog does not show check-the-API-key copy", async () => {
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [],
			value: { liveCatalogStatus: "ready", liveCatalog: [] },
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	const root = await renderConfig({ form, t: (k: string) => en[k] ?? k });
	const text = root.root
		.findAll((n: ReactTestInstance) => typeof n.props?.children === "string")
		.map((n) => String(n.props.children))
		.join("\n");
	assert.match(text, /empty/i);
	assert.doesNotMatch(text, /check the API key/i);
	assert.doesNotMatch(text, /проверьте API-ключ/i);
});

test("models UI: loading state is visible while the node fetches the catalog", async () => {
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [],
			value: { liveCatalogStatus: "loading", liveCatalog: [{ id: "default", name: "Cursor Default" }] },
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	const root = await renderConfig({ form, t: (k: string) => en[k] ?? k });
	const text = root.root
		.findAll((n: ReactTestInstance) => typeof n.props?.children === "string")
		.map((n) => String(n.props.children))
		.join("\n");
	assert.match(text, /loading model catalog/i);
	assert.doesNotMatch(text, /Cursor Default/);
});

test("models UI: catalog failure shows the node's reason instead of the fallback model", async () => {
	const form = {
		getSnapshot: () => ({
			status: "ready",
			writable: true,
			revision: 1,
			secrets: [],
			value: {
				liveCatalogStatus: "error",
				liveCatalogError: "Invalid User API Key (HTTP 401)",
				liveCatalog: [{ id: "default", name: "Cursor Default" }],
			},
		}),
		subscribe: (cb: () => void) => {
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	const root = await renderConfig({ form, t: (k: string) => en[k] ?? k });
	const alert = findFailureNotice(root);
	assert.match(String(alert.props.children[0].props.children), /Invalid User API Key \(HTTP 401\)/);
	const text = root.root
		.findAll((n: ReactTestInstance) => typeof n.props?.children === "string")
		.map((n) => String(n.props.children))
		.join("\n");
	assert.match(text, /Check the API key/);
	assert.doesNotMatch(text, /Cursor Default/);
});

test("models UI: save followed by a failed refetch reports the error without showing the fallback", async () => {
	let revision = 1;
	const subs: Array<() => void> = [];
	const value: Record<string, unknown> = {
		liveCatalogStatus: "ready",
		liveCatalog: [{ id: "composer", name: "Composer 2.5" }],
	};
	const form = {
		getSnapshot: () => ({ status: "ready", writable: true, revision, secrets: [], value }),
		subscribe: (cb: () => void) => {
			subs.push(cb);
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	const root = await renderConfig({ form, t: (k: string) => en[k] ?? k });
	await act(() => {
		findInput(root).props.onChange({ target: { value: "key" } });
	});
	await act(async () => {
		await findSave(root).props.onClick();
	});
	await act(() => {
		value.liveCatalogStatus = "loading";
		value.liveCatalog = [{ id: "default", name: "Cursor Default" }];
		for (const cb of subs) cb();
	});
	let text = root.root
		.findAll((n: ReactTestInstance) => typeof n.props?.children === "string")
		.map((n) => String(n.props.children))
		.join("\n");
	assert.match(text, /loading model catalog/i);
	await act(() => {
		value.liveCatalogStatus = "error";
		value.liveCatalogError = "Invalid User API Key (HTTP 401)";
		for (const cb of subs) cb();
	});
	text = root.root
		.findAll((n: ReactTestInstance) => typeof n.props?.children === "string")
		.map((n) => String(n.props.children))
		.join("\n");
	assert.match(text, /could not load the model catalog/i);
	assert.match(text, /Invalid User API Key \(HTTP 401\)/);
	assert.doesNotMatch(text, /Cursor Default/);
});

test("snapshot liveCatalog carries no apiKey value", () => {
	const snap = liveCatalogFromSnapshot({
		value: {
			liveCatalogStatus: "ready",
			liveCatalog: [{ id: "default", name: "Cursor Default" }],
			apiKey: "must-not-appear",
		},
	});
	assert.ok(snap.rows);
	const serialized = JSON.stringify(snap);
	assert.doesNotMatch(serialized, /must-not-appear/);
});

test("catalog snapshot refresh without revision change keeps key draft", async () => {
	let revision = 1;
	const subs: Array<() => void> = [];
	const snapshotBase = {
		status: "ready",
		writable: true,
		secrets: [] as unknown[],
		value: {
			liveCatalogStatus: "ready",
			liveCatalog: [{ id: "a", name: "A" }],
		},
	};
	const form = {
		getSnapshot: () => ({ ...snapshotBase, revision }),
		subscribe: (cb: () => void) => {
			subs.push(cb);
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	const root = await renderConfig({ form, t: (k: string) => k });
	const input = findInput(root);
	await act(() => {
		input.props.onChange({ target: { value: "draft-key" } });
	});
	assert.equal(findInput(root).props.value, "draft-key");
	snapshotBase.value.liveCatalog = [
		{ id: "a", name: "A" },
		{ id: "b", name: "B" },
	];
	await act(() => {
		for (const cb of subs) cb();
	});
	assert.equal(findInput(root).props.value, "draft-key");
	const wrap = root.root.find((n) => n.props?.["data-cursor-dsh-enabled-models"] !== undefined);
	const boxes = wrap.findAll((n: ReactTestInstance) => n.type === "input" && n.props?.type === "checkbox");
	assert.equal(boxes.length, 2);
});

test("revision change resets draft", async () => {
	let rev = 1;
	const subs: Array<() => void> = [];
	const form = {
		getSnapshot: () => ({ status: "ready", writable: true, revision: rev, secrets: [] }),
		subscribe: (cb: () => void) => {
			subs.push(cb);
			cb();
			return () => {};
		},
		mutate: async () => true,
	};
	const root = await renderConfig({ form, t: (k: string) => k });
	const input = findInput(root);
	await act(() => {
		input.props.onChange({ target: { value: "typed" } });
	});
	assert.equal(findInput(root).props.value, "typed");
	await act(() => {
		rev = 2;
		for (const cb of subs) cb();
	});
	assert.equal(findInput(root).props.value, "");
});
