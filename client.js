// Browser half of cursor-dsh-provider: API key card on the Plugins bundle page (between README and Components).
// Self-contained for Desktop web-boot: sync require("react") only — no relative client*.js requires.
window.__ModuleLoader__.load({
	id: "cursor-dsh-provider",
	factory: (require) => {
		const React = require("react");

		const NS = "cursorDshProviderApiKey";
		const PACKAGE = "cursor-dsh-provider";
		const ROW_ID = "llm-cursor";
		const API_KEY_PATH = ["apiKey"];
		const ENABLED_MODELS_PATH = ["enabledModels"];
		const MODEL_OPTIONS_PATH = ["modelOptions"];

		const en = {
			summary:
				"Enter your Grok Build API key for this plugin, or rely on DSH credentials and the launch environment.",
			title: "Grok Build API key",
			loading: "Loading settings…",
			unavailable: "Configuration is not available for this plugin.",
			readOnly: "This profile does not accept configuration writes.",
			apiKeyLabel: "API key",
			apiKeyHint:
				"Paste a new key to store it in plugin settings (write-only field). Save applies immediately. Use Remove only when you want to clear the stored key.",
			statusLabel: "Status",
			keySavedInPlugin: "Saved in plugin settings",
			keyNotSavedInPlugin: "Not saved in plugin settings",
			keyOtherSourcesNote:
				"Credentials or CURSOR_API_KEY may still apply when the key is not saved here.",
			keySet: "Saved in plugin settings",
			keyUnset: "Not saved in plugin settings",
			removeKey: "Remove stored key",
			removePending: "The stored key will be removed when you save.",
			save: "Save",
			saving: "Saving…",
			saved: "Saved",
			noChanges: "Nothing to save",
			failed: "Could not save",
			modelsTitle: "Models shown in Desktop",
			modelsHint:
				"Choose which Grok Build models appear in chat pickers and Settings → Models → Grok Build. An empty selection (all checked) shows every model from the live catalog.",
			modelsLoading: "Loading model catalog…",
			modelsPending: "Waiting for the model catalog from the Harness node…",
			modelsEmpty: "The live model catalog is empty.",
			modelsUnavailable: "Model catalog is unavailable (check the API key).",
			modelsFailed: "Could not load the model catalog.",
			modelsFailedHint: "Check the API key and the connection to Grok Build.",
			contextLabel: "Context",
			contextDefault: "Default (global)",
			speedLabel: "Speed",
			speedFast: "Fast",
			speedNormal: "Normal",
			modelsSelectAll: "Select all",
			modelsClearAll: "Clear all",
			modelsSaveNeedsOne: "Select at least one model",
		};

		const ru = {
			summary:
				"Введите API-ключ Grok Build для этого плагина либо используйте учётные данные DSH и окружение запуска.",
			title: "API-ключ Grok Build",
			loading: "Загрузка настроек…",
			unavailable: "Настройки для этого плагина недоступны.",
			readOnly: "Этот профиль не принимает запись настроек.",
			apiKeyLabel: "API-ключ",
			apiKeyHint:
				"Вставьте новый ключ, чтобы сохранить его в настройках плагина (поле только для ввода). Сохранение применяется сразу. «Удалить» — только если нужно убрать сохранённый ключ.",
			statusLabel: "Состояние",
			keySavedInPlugin: "Сохранено в настройках плагина",
			keyNotSavedInPlugin: "Не сохранено в настройках плагина",
			keyOtherSourcesNote:
				"Когда здесь ключ не сохранён, могут использоваться учётные данные DSH или переменная CURSOR_API_KEY.",
			keySet: "Сохранено в настройках плагина",
			keyUnset: "Не сохранено в настройках плагина",
			removeKey: "Удалить сохранённый ключ",
			removePending: "Сохранённый ключ будет удалён после нажатия «Сохранить».",
			save: "Сохранить",
			saving: "Сохранение…",
			saved: "Сохранено",
			noChanges: "Нечего сохранять",
			failed: "Не удалось сохранить",
			modelsTitle: "Модели в Desktop",
			modelsHint:
				"Выберите, какие модели Grok Build показывать в выборе чата и в Настройки → Модели → Grok Build. Если отмечены все (пустой список), показывается весь каталог из API.",
			modelsLoading: "Загрузка каталога моделей…",
			modelsPending: "Ожидание каталога моделей от узла Harness…",
			modelsEmpty: "Живой каталог моделей пуст.",
			modelsUnavailable: "Каталог моделей недоступен (проверьте API-ключ).",
			modelsFailed: "Не удалось загрузить каталог моделей.",
			modelsFailedHint: "Проверьте API-ключ и доступ к Grok Build.",
			contextLabel: "Контекст",
			contextDefault: "По умолчанию (глобально)",
			speedLabel: "Скорость",
			speedFast: "Быстрый",
			speedNormal: "Обычный",
			modelsSelectAll: "Выбрать все",
			modelsClearAll: "Снять все",
			modelsSaveNeedsOne: "выберите хотя бы одну модель",
		};

		const styles = {
			root: {
				display: "flex",
				flexDirection: "column",
				gap: "14px",
				padding: "4px 0",
				fontSize: "13px",
				lineHeight: "20px",
			},
			row: { display: "flex", flexDirection: "column", gap: "4px" },
			label: { color: "var(--dsw-alias-label-primary)", fontWeight: 500 },
			hint: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px", lineHeight: "18px" },
			presence: { color: "var(--dsw-alias-label-secondary)", fontSize: "12px" },
			statusRow: {
				display: "flex",
				flexDirection: "row",
				alignItems: "center",
				gap: "8px",
				flexWrap: "wrap",
			},
			statusLabel: { color: "var(--dsw-alias-label-tertiary)", fontSize: "12px" },
			statusBadge: {
				display: "inline-flex",
				alignItems: "center",
				padding: "2px 8px",
				borderRadius: "999px",
				fontSize: "12px",
				fontWeight: 500,
				lineHeight: "18px",
			},
			statusSaved: {
				color: "var(--dsw-alias-state-success-primary, #30a46c)",
				background: "var(--dsw-alias-state-success-secondary, rgba(48, 164, 108, 0.12))",
			},
			statusNotSaved: {
				color: "var(--dsw-alias-label-secondary)",
				background: "var(--dsw-alias-bg-base)",
				border: "0.5px solid var(--dsw-alias-border-l2)",
			},
			input: {
				boxSizing: "border-box",
				width: "100%",
				height: "32px",
				padding: "0 10px",
				color: "var(--dsw-alias-label-primary)",
				background: "var(--dsw-alias-bg-base)",
				border: "0.5px solid var(--dsw-alias-border-l2)",
				borderRadius: "var(--dsw-radius-md)",
				font: "inherit",
			},
			actions: { display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" },
			button: {
				height: "32px",
				padding: "0 14px",
				borderRadius: "var(--dsw-radius-md)",
				border: "0.5px solid var(--dsw-alias-border-l3)",
				background: "transparent",
				color: "var(--dsw-alias-label-primary)",
				font: "inherit",
				cursor: "pointer",
			},
			primary: {
				background: "var(--dsw-alias-button-primary-fill)",
				borderColor: "transparent",
				color: "var(--dsw-alias-label-primary-foreground)",
				fontWeight: 500,
			},
			danger: {
				borderColor: "var(--dsw-alias-border-l3)",
			},
			ok: { color: "var(--dsw-alias-label-tertiary)" },
			fail: { color: "var(--dsw-alias-state-error-primary, #e5484d)" },
			errorBox: { display: "flex", flexDirection: "column", gap: "2px" },
			models: { display: "flex", flexDirection: "column", gap: "6px", marginTop: "4px" },
			checkRow: {
				display: "flex",
				alignItems: "center",
				gap: "8px",
				flexWrap: "wrap",
			},
			checkbox: { width: "16px", height: "16px", margin: 0 },
			modelExtras: { display: "flex", alignItems: "center", gap: "8px", marginLeft: "auto", flexWrap: "wrap" },
			select: {
				boxSizing: "border-box",
				height: "28px",
				padding: "0 8px",
				color: "var(--dsw-alias-label-primary)",
				background: "var(--dsw-alias-bg-base)",
				border: "0.5px solid var(--dsw-alias-border-l2)",
				borderRadius: "var(--dsw-radius-md)",
				font: "inherit",
				maxWidth: "10rem",
			},
			toggle: {
				display: "inline-flex",
				alignItems: "center",
				gap: "4px",
				fontSize: "12px",
				color: "var(--dsw-alias-label-secondary)",
			},
		};

		/** In-memory draft marker only (never persisted): «none checked». */
		const ENABLED_MODELS_DRAFT_NONE_MARK = "\0cursor-dsh-enabled-models-draft-none";

		/** @param {unknown} value */
		function normalizeEnabledModels(value) {
			if (!Array.isArray(value)) return [];
			return value.map((id) => String(id).trim()).filter(Boolean);
		}

		/** @param {readonly string[]} enabledModels */
		function isEnabledModelsDraftNone(enabledModels) {
			return enabledModels.length === 1 && enabledModels[0] === ENABLED_MODELS_DRAFT_NONE_MARK;
		}

		/** @returns {string[]} */
		function enabledModelsDraftNone() {
			return [ENABLED_MODELS_DRAFT_NONE_MARK];
		}

		/**
		 * @param {readonly string[]} catalogIds
		 * @param {readonly string[]} enabledModels
		 */
		function resolveEnabledModelsSelection(catalogIds, enabledModels) {
			if (isEnabledModelsDraftNone(enabledModels)) return [];
			if (!enabledModels.length) return [...catalogIds];
			return enabledModels.filter((id) => catalogIds.includes(id));
		}

		/**
		 * @param {readonly string[]} catalogIds
		 * @param {readonly string[]} enabledModels
		 */
		function enabledModelsToCheckedSet(catalogIds, enabledModels) {
			if (isEnabledModelsDraftNone(enabledModels)) return new Set();
			if (!enabledModels.length) return new Set(catalogIds);
			return new Set(enabledModels.filter((id) => catalogIds.includes(id)));
		}

		/**
		 * @param {readonly string[]} left
		 * @param {readonly string[]} right
		 */
		function enabledModelsConfigEqual(left, right) {
			if (isEnabledModelsDraftNone(left)) return false;
			return sameStringArray(left, right);
		}

		/**
		 * @param {readonly string[]} catalogIds
		 * @param {readonly string[]} enabledModels
		 * @param {string} modelId
		 * @param {boolean} nextChecked
		 */
		function toggleEnabledModels(catalogIds, enabledModels, modelId, nextChecked) {
			const catalog = [...catalogIds];
			const current = resolveEnabledModelsSelection(catalogIds, enabledModels);
			let next;
			if (nextChecked) {
				next = [...new Set([...current, modelId])].filter((id) => catalog.includes(id));
			} else {
				next = current.filter((id) => id !== modelId);
			}
			if (next.length === 0) return enabledModelsDraftNone();
			const allEnabled = catalog.length > 0 && catalog.every((id) => next.includes(id));
			return allEnabled ? [] : next;
		}

		/** @returns {string[]} */
		function selectAllEnabledModelsDraft() {
			return [];
		}

		/** @returns {string[]} */
		function clearAllEnabledModelsDraft() {
			return enabledModelsDraftNone();
		}

		/**
		 * @param {readonly string[]} left
		 * @param {readonly string[]} right
		 */
		function sameStringArray(left, right) {
			if (left.length !== right.length) return false;
			for (let i = 0; i < left.length; i++) {
				if (left[i] !== right[i]) return false;
			}
			return true;
		}

		/** @param {{ value?: unknown }} snapshot */
		function enabledModelsFromSnapshot(snapshot) {
			const value = snapshot && typeof snapshot === "object" ? snapshot.value : undefined;
			if (!value || typeof value !== "object") return [];
			return normalizeEnabledModels(/** @type {{ enabledModels?: unknown }} */ (value).enabledModels);
		}

		/** @param {unknown} raw */
		function normalizeModelOptions(raw) {
			if (!raw || typeof raw !== "object") return {};
			/** @type {Record<string, { context?: string; fast?: boolean }>} */
			const out = {};
			for (const [key, entry] of Object.entries(/** @type {Record<string, unknown>} */ (raw))) {
				const id = String(key).trim();
				if (!id || !entry || typeof entry !== "object") continue;
				const row = {};
				const ctx = /** @type {{ context?: unknown; fast?: unknown }} */ (entry).context;
				if (typeof ctx === "string" && ctx.trim()) row.context = ctx.trim();
				if (/** @type {{ fast?: unknown }} */ (entry).fast === true) row.fast = true;
				if (row.context || row.fast) out[id] = row;
			}
			return out;
		}

		/** @param {{ value?: unknown }} snapshot */
		function modelOptionsFromSnapshot(snapshot) {
			const value = snapshot && typeof snapshot === "object" ? snapshot.value : undefined;
			if (!value || typeof value !== "object") return {};
			return normalizeModelOptions(/** @type {{ modelOptions?: unknown }} */ (value).modelOptions);
		}

		/**
		 * @param {Record<string, { context?: string; fast?: boolean }>} left
		 * @param {Record<string, { context?: string; fast?: boolean }>} right
		 */
		function sameModelOptions(left, right) {
			const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
			for (const key of keys) {
				const a = left[key];
				const b = right[key];
				const aCtx = a?.context ?? "";
				const bCtx = b?.context ?? "";
				const aFast = a?.fast === true;
				const bFast = b?.fast === true;
				if (aCtx !== bCtx || aFast !== bFast) return false;
			}
			return true;
		}

		/**
		 * @param {Record<string, { context?: string; fast?: boolean }>} draft
		 */
		function sparseModelOptionsPayload(draft) {
			const out = {};
			for (const [id, row] of Object.entries(draft)) {
				if (!row || typeof row !== "object") continue;
				const next = {};
				if (typeof row.context === "string" && row.context.trim()) next.context = row.context.trim();
				if (row.fast === true) next.fast = true;
				if (next.context || next.fast) out[id] = next;
			}
			return out;
		}

		/** @param {string} tag */
		function parseContextTiersTag(tag) {
			if (typeof tag !== "string" || !tag.startsWith("cursor/context-tiers:")) return [];
			return tag
				.slice("cursor/context-tiers:".length)
				.split(",")
				.map((v) => v.trim())
				.filter(Boolean);
		}

		/** @param {{ contextTiers?: unknown; hasFast?: unknown; inputModalities?: unknown }} row */
		/**
		 * Read ephemeral catalog published by the node via volatile Config fields in the form snapshot.
		 * @param {{ value?: unknown }} snapshot
		 */
		function liveCatalogFromSnapshot(snapshot) {
			const value = snapshot && typeof snapshot === "object" ? snapshot.value : undefined;
			if (!value || typeof value !== "object") {
				return { rows: null, status: "pending", error: null };
			}
			const statusRaw = /** @type {Record<string, unknown>} */ (value).liveCatalogStatus;
			const status =
				statusRaw === "loading" || statusRaw === "ready" || statusRaw === "error" ? statusRaw : "pending";
			const rawError = /** @type {Record<string, unknown>} */ (value).liveCatalogError;
			const error =
				status === "error" && typeof rawError === "string" && rawError.length > 0 ? rawError : null;
			const raw = /** @type {Record<string, unknown>} */ (value).liveCatalog;
			if (!Array.isArray(raw)) return { rows: null, status, error };
			const rows = raw
				.filter((row) => row && typeof row === "object" && typeof row.id === "string" && row.id.length > 0)
				.map((row) => {
					const meta = catalogRowMeta(row);
					return {
						id: row.id,
						name: typeof row.name === "string" && row.name.length > 0 ? row.name : row.id,
						contextTiers: meta.contextTiers,
						hasFast: meta.hasFast,
					};
				});
			return { rows, status, error };
		}

		function catalogRowMeta(row) {
			if (Array.isArray(row.contextTiers)) {
				const tiers = row.contextTiers.map((v) => String(v)).filter(Boolean);
				return { contextTiers: tiers, hasFast: row.hasFast === true };
			}
			const mods = Array.isArray(row.inputModalities) ? row.inputModalities : [];
			/** @type {string[]} */
			const contextTiers = [];
			for (const tag of mods) {
				if (typeof tag !== "string") continue;
				if (tag.startsWith("cursor/context-tiers:")) contextTiers.push(...parseContextTiersTag(tag));
			}
			return { contextTiers, hasFast: row.hasFast === true || mods.includes("cursor/fast") };
		}

		/**
		 * Models that show per-model controls: full catalog when allowlist empty, else allowlisted ids only.
		 * @param {readonly string[]} catalogIds
		 * @param {readonly string[]} enabledModels
		 */
		function modelOptionsVisibleIds(catalogIds, enabledModels) {
			if (isEnabledModelsDraftNone(enabledModels)) return new Set();
			if (!enabledModels.length) return new Set(catalogIds);
			return new Set(enabledModels.filter((id) => catalogIds.includes(id)));
		}

		/** @param {unknown} p */
		function normalizePath(p) {
			if (Array.isArray(p)) return p;
			if (typeof p === "string" && p.length) return p.split(".");
			return [];
		}

		/**
		 * Whether the form marks this secret path as set (value is never shipped to the client).
		 * @param {{ secrets?: unknown }} snapshot
		 * @param {string[]} want
		 */
		function secretPathIsSet(snapshot, want) {
			const secrets = snapshot && snapshot.secrets;
			if (!Array.isArray(secrets)) return false;
			for (const entry of secrets) {
				if (!entry || typeof entry !== "object") continue;
				const path = normalizePath(entry.path);
				if (path.length !== want.length) continue;
				let match = true;
				for (let i = 0; i < want.length; i++) {
					if (path[i] !== want[i]) {
						match = false;
						break;
					}
				}
				if (match && entry.set === true) return true;
			}
			return false;
		}

		/**
		 * @param {typeof import("react")} React_
		 */
		function makeConfigPage(React_) {
			const h = React_.createElement;

			function ConfigPage(props) {
				const t = typeof props.t === "function" ? props.t : (key) => en[key] ?? key;
				const form = props.form;
				const [snapshot, setSnapshot] = React_.useState(
					() =>
						form !== undefined && typeof form.getSnapshot === "function"
							? form.getSnapshot()
							: undefined,
				);
				const [draftKey, setDraftKey] = React_.useState("");
				const [markRemove, setMarkRemove] = React_.useState(false);
				const [draftEnabledModels, setDraftEnabledModels] = React_.useState(null);
				const [draftModelOptions, setDraftModelOptions] = React_.useState(null);
				const [catalog, setCatalog] = React_.useState(
					/** @type {Array<{ id: string; name: string; contextTiers?: string[]; hasFast?: boolean }> | null} */ (
						null
					),
				);
				const [catalogStatus, setCatalogStatus] = React_.useState("idle");
				const [catalogError, setCatalogError] = React_.useState(null);
				const [saving, setSaving] = React_.useState(false);
				const [notice, setNotice] = React_.useState(null);
				const revision = snapshot ? snapshot.revision : undefined;

				React_.useEffect(() => {
					if (
						form === undefined ||
						typeof form.getSnapshot !== "function" ||
						typeof form.subscribe !== "function"
					)
						return undefined;
					const publish = () => setSnapshot(form.getSnapshot());
					publish();
					return form.subscribe(publish);
				}, [form]);

				React_.useEffect(() => {
					setDraftKey("");
					setMarkRemove(false);
					setDraftEnabledModels(null);
					setDraftModelOptions(null);
					setNotice(null);
				}, [revision]);

				React_.useEffect(() => {
					if (snapshot === undefined) {
						setCatalog(null);
						setCatalogStatus(form === undefined ? "idle" : "pending");
						setCatalogError(null);
						return;
					}
					const live = liveCatalogFromSnapshot(snapshot);
					if (live.status === "loading") {
						setCatalog(null);
						setCatalogStatus("loading");
						setCatalogError(null);
						return;
					}
					if (live.status === "error") {
						// Keep the failure visible: the fallback row is not a usable catalog.
						setCatalog(null);
						setCatalogStatus("failed");
						setCatalogError(live.error);
						return;
					}
					setCatalogError(null);
					if (!live.rows) {
						setCatalog(null);
						setCatalogStatus(live.status === "pending" ? "pending" : "empty");
						return;
					}
					setCatalog(live.rows);
					setCatalogStatus(live.rows.length ? "ready" : "empty");
				}, [form, snapshot]);

				if (props.view === "summary") return h("span", null, t("summary"));

				if (form === undefined || snapshot === undefined)
					return h("p", { style: styles.hint }, t("unavailable"));
				if (snapshot.status === "loading") return h("p", { style: styles.hint }, t("loading"));
				if (snapshot.status === "unavailable") return h("p", { style: styles.hint }, t("unavailable"));

				const writable = snapshot.writable === true;
				const keyPresent = secretPathIsSet(snapshot, API_KEY_PATH);
				const savedEnabledModels = enabledModelsFromSnapshot(snapshot);
				const effectiveEnabledModels =
					draftEnabledModels === null ? savedEnabledModels : draftEnabledModels;
				const savedModelOptions = modelOptionsFromSnapshot(snapshot);
				const effectiveModelOptions =
					draftModelOptions === null ? savedModelOptions : draftModelOptions;
				const catalogIds = catalog ? catalog.map((row) => row.id) : [];
				const checkedModels = enabledModelsToCheckedSet(catalogIds, effectiveEnabledModels);
				const optionsVisible = modelOptionsVisibleIds(catalogIds, effectiveEnabledModels);
				const modelsDirty =
					draftEnabledModels !== null &&
					!enabledModelsConfigEqual(draftEnabledModels, savedEnabledModels);
				const zeroModelsChecked =
					isEnabledModelsDraftNone(effectiveEnabledModels) || checkedModels.size === 0;
				const modelOptionsDirty =
					draftModelOptions !== null && !sameModelOptions(draftModelOptions, savedModelOptions);

				const save = async () => {
					if (saving || !writable) return;
					setSaving(true);
					setNotice(null);
					try {
						if (modelsDirty && zeroModelsChecked) {
							setNotice({ ok: false, text: t("modelsSaveNeedsOne") });
							return;
						}
						const ops = [];
						if (markRemove) ops.push({ op: "unset", path: API_KEY_PATH });
						else {
							const next = String(draftKey ?? "").trim();
							if (next.length > 0) ops.push({ op: "set", path: API_KEY_PATH, value: next });
						}
						if (modelsDirty) {
							if (
								!isEnabledModelsDraftNone(effectiveEnabledModels) &&
								effectiveEnabledModels.length === 0
							)
								ops.push({ op: "unset", path: ENABLED_MODELS_PATH });
							else if (!isEnabledModelsDraftNone(effectiveEnabledModels))
								ops.push({
									op: "set",
									path: ENABLED_MODELS_PATH,
									value: effectiveEnabledModels,
								});
						}
						if (modelOptionsDirty) {
							const sparse = sparseModelOptionsPayload(effectiveModelOptions);
							if (Object.keys(sparse).length === 0) ops.push({ op: "unset", path: MODEL_OPTIONS_PATH });
							else ops.push({ op: "set", path: MODEL_OPTIONS_PATH, value: sparse });
						}
						if (ops.length === 0) {
							setNotice({ ok: true, text: t("noChanges") });
							return;
						}
						const accepted = await form.mutate(ops, snapshot.revision);
						if (accepted) {
							setNotice({ ok: true, text: t("saved") });
							setDraftKey("");
							setMarkRemove(false);
							setDraftEnabledModels(null);
							setDraftModelOptions(null);
						} else {
							setNotice({ ok: false, text: t("failed") });
						}
					} catch (err) {
						const message =
							err && typeof err === "object" && typeof err.message === "string" && err.message.trim()
								? err.message.trim()
								: t("failed");
						setNotice({ ok: false, text: message });
					} finally {
						setSaving(false);
					}
				};

				const onModelToggle = (modelId, nextChecked) => {
					const next = toggleEnabledModels(catalogIds, effectiveEnabledModels, modelId, nextChecked);
					setDraftEnabledModels(next);
					setNotice(null);
				};

				const onSelectAllModels = () => {
					setDraftEnabledModels(selectAllEnabledModelsDraft());
					setNotice(null);
				};

				const onClearAllModels = () => {
					setDraftEnabledModels(clearAllEnabledModelsDraft());
					setNotice(null);
				};

				const onContextChange = (modelId, value) => {
					setDraftModelOptions((prev) => {
						const base = prev ?? { ...savedModelOptions };
						const row = { ...(base[modelId] ?? {}) };
						if (!value) delete row.context;
						else row.context = value;
						const next = { ...base };
						if (!row.context && !row.fast) delete next[modelId];
						else next[modelId] = row;
						return next;
					});
					setNotice(null);
				};

				const onFastToggle = (modelId, nextFast) => {
					setDraftModelOptions((prev) => {
						const base = prev ?? { ...savedModelOptions };
						const row = { ...(base[modelId] ?? {}) };
						if (nextFast) row.fast = true;
						else delete row.fast;
						const next = { ...base };
						if (!row.context && !row.fast) delete next[modelId];
						else next[modelId] = row;
						return next;
					});
					setNotice(null);
				};

				const requestRemove = () => {
					setMarkRemove(true);
					setDraftKey("");
					setNotice(null);
				};

				const onKeyChange = (event) => {
					setDraftKey(event.target.value);
					setMarkRemove(false);
					setNotice(null);
				};

				const statusKey = keyPresent ? "keySavedInPlugin" : "keyNotSavedInPlugin";
				return h("div", { style: styles.root, "data-cursor-dsh-provider-api-key": "" }, [
					h("div", { style: styles.row, key: "title" }, [h("span", { style: styles.label }, t("title"))]),
					h("div", { style: styles.statusRow, key: "status", "data-api-key-saved": keyPresent ? "true" : "false" }, [
						h("span", { style: styles.statusLabel, key: "status-label" }, t("statusLabel")),
						h(
							"span",
							{
								key: "status-badge",
								style: {
									...styles.statusBadge,
									...(keyPresent ? styles.statusSaved : styles.statusNotSaved),
								},
								role: "status",
								"aria-live": "polite",
							},
							t(statusKey),
						),
					]),
					!keyPresent
						? h("p", { style: styles.hint, key: "other-sources" }, t("keyOtherSourcesNote"))
						: null,
					!writable ? h("p", { style: styles.hint, key: "readonly" }, t("readOnly")) : null,
					h("label", { style: styles.row, key: "field" }, [
						h("span", { style: styles.label, key: "label" }, t("apiKeyLabel")),
						h("input", {
							key: "input",
							style: styles.input,
							type: "password",
							autoComplete: "off",
							value: draftKey,
							disabled: !writable || saving || markRemove,
							onChange: onKeyChange,
							placeholder: t("apiKeyLabel"),
						}),
						h("span", { style: styles.hint, key: "hint" }, t("apiKeyHint")),
					]),
					writable && keyPresent
						? h("div", { key: "remove-wrap", style: styles.row }, [
								h(
									"button",
									{
										type: "button",
										style: { ...styles.button, ...styles.danger },
										disabled: saving,
										onClick: requestRemove,
									},
									t("removeKey"),
								),
								markRemove
									? h("span", { style: styles.hint, key: "remove-pending" }, t("removePending"))
									: null,
							])
						: null,
					h("div", { style: styles.row, key: "models" }, [
						h("span", { style: styles.label, key: "models-title" }, t("modelsTitle")),
						h("span", { style: styles.hint, key: "models-hint" }, t("modelsHint")),
						catalogStatus === "loading"
							? h(
									"p",
									{ style: styles.hint, key: "models-loading", role: "status", "aria-live": "polite" },
									t("modelsLoading"),
								)
							: catalogStatus === "pending"
								? h("p", { style: styles.hint, key: "models-pending" }, t("modelsPending"))
								: catalogStatus === "failed"
									? h("div", { style: styles.errorBox, key: "models-failed", role: "alert" }, [
											h(
												"p",
												{ style: styles.fail, key: "models-failed-message", "data-cursor-dsh-catalog-error": "" },
												`${t("modelsFailed")}${catalogError ? ` ${catalogError}` : ""}`,
											),
											h("p", { style: styles.hint, key: "models-failed-hint" }, t("modelsFailedHint")),
										])
									: catalogStatus === "empty"
										? h("p", { style: styles.hint, key: "models-empty" }, t("modelsEmpty"))
										: !catalog?.length
											? h("p", { style: styles.hint, key: "models-empty" }, t("modelsEmpty"))
											: h(
											"div",
											{ style: styles.models, key: "models-list", "data-cursor-dsh-enabled-models": "" },
											[
												h("div", { style: styles.actions, key: "models-bulk" }, [
													h(
														"button",
														{
															type: "button",
															style: styles.button,
															disabled: !writable || saving,
															onClick: onSelectAllModels,
														},
														t("modelsSelectAll"),
													),
													h(
														"button",
														{
															type: "button",
															style: styles.button,
															disabled: !writable || saving,
															onClick: onClearAllModels,
														},
														t("modelsClearAll"),
													),
												]),
												...catalog.map((row) => {
												const tiers =
													Array.isArray(row.contextTiers) && row.contextTiers.length > 1
														? row.contextTiers
														: [];
												const showOptions = optionsVisible.has(row.id);
												const rowOpts = effectiveModelOptions[row.id] ?? {};
												const extras = [];
												if (showOptions && tiers.length) {
													extras.push(
														h("label", { key: "ctx", style: styles.toggle }, [
															h("span", { key: "lbl" }, t("contextLabel")),
															h(
																"select",
																{
																	key: "sel",
																	style: styles.select,
																	disabled: !writable || saving,
																	value: rowOpts.context ?? "",
																	onChange: (event) =>
																		onContextChange(row.id, event.target.value),
																},
																[
																	h("option", { key: "def", value: "" }, t("contextDefault")),
																	...tiers.map((tier) =>
																		h("option", { key: tier, value: tier }, tier),
																	),
																],
															),
														]),
													);
												}
												if (showOptions && row.hasFast === true) {
													const fastOn = rowOpts.fast === true;
													extras.push(
														h(
															"label",
															{
																key: "fast",
																style: styles.toggle,
																title: t("speedLabel"),
															},
															[
																h("span", { key: "lbl" }, t("speedLabel")),
																h("input", {
																	key: "chk",
																	type: "checkbox",
																	style: styles.checkbox,
																	checked: fastOn,
																	disabled: !writable || saving,
																	onChange: (event) => onFastToggle(row.id, event.target.checked),
																}),
																h("span", { key: "val" }, t(fastOn ? "speedFast" : "speedNormal")),
															],
														),
													);
												}
												return h(
													"div",
													{
														key: row.id,
														style: styles.checkRow,
														"data-model-id": row.id,
													},
													[
														h(
															"label",
															{ key: "enable", style: { display: "flex", alignItems: "center", gap: "8px" } },
															[
																h("input", {
																	key: "box",
																	type: "checkbox",
																	style: styles.checkbox,
																	checked: checkedModels.has(row.id),
																	disabled: !writable || saving,
																	onChange: (event) => onModelToggle(row.id, event.target.checked),
																}),
																h("span", { key: "name" }, row.name),
															],
														),
														extras.length
															? h("div", { key: "extras", style: styles.modelExtras }, extras)
															: null,
													],
												);
											}),
											],
										),
					]),
					h("div", { style: styles.actions, key: "actions" }, [
						h(
							"button",
							{
								type: "button",
								style: { ...styles.button, ...styles.primary },
								disabled: !writable || saving,
								onClick: save,
							},
							t(saving ? "saving" : "save"),
						),
						notice === null
							? null
							: h(
									"span",
									{
										key: "notice",
										style: notice.ok ? styles.ok : styles.fail,
										role: notice.ok ? "status" : "alert",
									},
									notice.text,
								),
					]),
				]);
			}

			return ConfigPage;
		}

		const inject = ["slots", "locale", "configForms"];

		/**
		 * @param {ReturnType<typeof makeConfigPage>} ConfigPage
		 */
		function makeApply(ConfigPage) {
			/** @param {object} ctx */
			return function apply(ctx) {
				ctx.effect(() => ctx.locale.register(NS, { en, ru }), "cursor-dsh-provider: locale");
				const t = ctx.locale.bind(NS);
				const form = ctx.configForms.get(ROW_ID);
				ctx.effect(
					() =>
						ctx.configForms.whileServed([ROW_ID], () =>
							ctx.slots.inject("plugins.bundle.config", () =>
								ctx.slots.register(
									{
										name: "plugins.bundle.config",
										key: PACKAGE,
										locale: NS,
										inject: () => ({ t, form }),
									},
									ConfigPage,
								),
							),
						),
					"cursor-dsh-provider: plugin page config",
				);
			};
		}

		const ConfigPage = makeConfigPage(React);
		const exports = {};
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		exports.apply = makeApply(ConfigPage);
		exports.inject = inject;
		exports.secretPathIsSet = secretPathIsSet;
		exports.normalizeEnabledModels = normalizeEnabledModels;
		exports.isEnabledModelsDraftNone = isEnabledModelsDraftNone;
		exports.enabledModelsDraftNone = enabledModelsDraftNone;
		exports.resolveEnabledModelsSelection = resolveEnabledModelsSelection;
		exports.enabledModelsToCheckedSet = enabledModelsToCheckedSet;
		exports.enabledModelsConfigEqual = enabledModelsConfigEqual;
		exports.toggleEnabledModels = toggleEnabledModels;
		exports.selectAllEnabledModelsDraft = selectAllEnabledModelsDraft;
		exports.clearAllEnabledModelsDraft = clearAllEnabledModelsDraft;
		exports.sameStringArray = sameStringArray;
		exports.enabledModelsFromSnapshot = enabledModelsFromSnapshot;
		exports.normalizeModelOptions = normalizeModelOptions;
		exports.modelOptionsFromSnapshot = modelOptionsFromSnapshot;
		exports.sameModelOptions = sameModelOptions;
		exports.sparseModelOptionsPayload = sparseModelOptionsPayload;
		exports.modelOptionsVisibleIds = modelOptionsVisibleIds;
		exports.liveCatalogFromSnapshot = liveCatalogFromSnapshot;
		exports.catalogRowMeta = catalogRowMeta;
		exports.parseContextTiersTag = parseContextTiersTag;
		exports.makeConfigPage = makeConfigPage;
		exports.makeApply = makeApply;
		exports.en = en;
		exports.ru = ru;
		return exports;
	},
});
