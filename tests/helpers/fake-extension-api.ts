import type {
	AutocompleteProviderFactory,
	ExtensionAPI,
	RegisteredCommand,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

/**
 * Minimal in-memory stand-ins for Pi's `ExtensionAPI` and `ExtensionContext`, enough to load the
 * classic extensions under `extensions/` without a Pi process, a terminal or a session file.
 * Everything the extensions register or emit is recorded so tests can assert on it.
 */

type AnyHandler = (event: unknown, ctx: unknown) => unknown;

export interface FakeNotice {
	message: string;
	type?: string;
}

export interface FakeSelectCall {
	title: string;
	options: string[];
}

/** Programmable answers for the non-TUI dialogs (`ctx.mode !== "tui"`). */
export interface FakeDialogAnswers {
	select?: (call: FakeSelectCall) => string | undefined;
	input?: (title: string, placeholder?: string) => string | undefined;
	confirm?: (title: string, message: string) => boolean;
}

export class FakeUI {
	readonly statuses = new Map<string, string | undefined>();
	readonly notices: FakeNotice[] = [];
	readonly autocompleteProviders: AutocompleteProviderFactory[] = [];
	readonly widgets = new Map<string, unknown>();
	/** Every `select` dialog shown, in order. */
	readonly selectCalls: FakeSelectCall[] = [];
	readonly confirmCalls: Array<{ title: string; message: string }> = [];
	/** Factories handed to `ctx.ui.custom`, in order (TUI-only overlays). */
	readonly customFactories: Array<(...args: unknown[]) => unknown> = [];
	answers: FakeDialogAnswers = {};

	setStatus(key: string, value: string | undefined): void {
		this.statuses.set(key, value);
	}

	notify(message: string, type?: string): void {
		this.notices.push({ message, type });
	}

	addAutocompleteProvider(factory: AutocompleteProviderFactory): void {
		this.autocompleteProviders.push(factory);
	}

	async select(title: string, options: string[]): Promise<string | undefined> {
		this.selectCalls.push({ title, options });
		return this.answers.select?.({ title, options });
	}

	async input(title: string, placeholder?: string): Promise<string | undefined> {
		return this.answers.input?.(title, placeholder);
	}

	async confirm(title: string, message: string): Promise<boolean> {
		this.confirmCalls.push({ title, message });
		return this.answers.confirm?.(title, message) ?? false;
	}

	setWidget(key: string, widget: unknown): void {
		this.widgets.set(key, widget);
	}

	setEditorComponent(): void {}

	custom<T>(factory: (...args: unknown[]) => unknown): Promise<T> {
		this.customFactories.push(factory);
		return new Promise<T>(() => {});
	}
}

export interface FakeCtxOptions {
	cwd: string;
	hasUI?: boolean;
	mode?: "tui" | "print" | "rpc";
	/** Session entries returned by `ctx.sessionManager.getBranch()`. */
	sessionBranch?: Array<{ type: string; customType?: string; data?: unknown }>;
	ui?: Partial<FakeUI>;
}

/** What `createFakeCtx` returns: the parts of `ExtensionContext` the classic extensions touch. */
export interface FakeCtx {
	cwd: string;
	mode: "tui" | "print" | "rpc";
	hasUI: boolean;
	sessionManager: {
		getBranch: () => FakeCtxOptions["sessionBranch"];
		getEntries: () => FakeCtxOptions["sessionBranch"];
	};
	ui: FakeUI;
	switchSession: () => Promise<never>;
}

export function createFakeCtx(options: FakeCtxOptions): FakeCtx {
	const ui = Object.assign(new FakeUI(), options.ui);
	const branch = options.sessionBranch ?? [];
	return {
		cwd: options.cwd,
		mode: options.mode ?? "print",
		hasUI: options.hasUI ?? false,
		sessionManager: {
			getBranch: () => branch,
			getEntries: () => branch,
		},
		ui,
		switchSession: async () => {
			throw new Error("switchSession must not be called by this test");
		},
	};
}

export interface FakeExtensionAPI {
	/** The object to pass as `pi` to an extension's default export. */
	pi: ExtensionAPI;
	commands: Map<string, RegisteredCommand>;
	tools: Map<string, ToolDefinition>;
	flags: Map<string, { description: string; type: string }>;
	shortcuts: Map<string, { description: string; handler: (ctx: unknown) => Promise<void> }>;
	/** `pi.on(event, handler)` registrations keyed by event name, in registration order. */
	handlers: Map<string, AnyHandler[]>;
	/** `pi.events.on(name, handler)` registrations keyed by event name. */
	busHandlers: Map<string, Array<(data: unknown) => void>>;
	entries: Array<{ type: string; data: unknown }>;
	messages: unknown[];
	/** Values `pi.getFlag(name)` returns. */
	flagValues: Map<string, boolean | string | undefined>;
	/** Run every `pi.on(event)` handler in registration order, awaiting each; returns the last handler's result. */
	emit(event: string, payload?: unknown, ctx?: unknown): Promise<unknown>;
	getActiveTools(): string[];
}

export function createFakeExtensionAPI(
	initialTools: string[] = ["read", "write", "edit", "bash", "ls", "find", "grep"],
): FakeExtensionAPI {
	const commands = new Map<string, RegisteredCommand>();
	const tools = new Map<string, ToolDefinition>();
	const flags = new Map<string, { description: string; type: string }>();
	const shortcuts = new Map<string, { description: string; handler: (ctx: unknown) => Promise<void> }>();
	const handlers = new Map<string, AnyHandler[]>();
	const busHandlers = new Map<string, Array<(data: unknown) => void>>();
	const entries: Array<{ type: string; data: unknown }> = [];
	const messages: unknown[] = [];
	const flagValues = new Map<string, boolean | string | undefined>();
	let activeTools = [...initialTools];

	const api: FakeExtensionAPI = {
		commands,
		tools,
		flags,
		shortcuts,
		handlers,
		busHandlers,
		entries,
		messages,
		flagValues,
		getActiveTools: () => [...activeTools],
		async emit(event, payload, ctx) {
			let result: unknown;
			for (const handler of handlers.get(event) ?? []) {
				result = await handler(payload, ctx);
			}
			return result;
		},
		pi: null as unknown as ExtensionAPI,
	};

	api.pi = {
		on(event: string, handler: AnyHandler) {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => {};
		},
		events: {
			on(name: string, handler: (data: unknown) => void) {
				busHandlers.set(name, [...(busHandlers.get(name) ?? []), handler]);
				return () => {};
			},
			emit(name: string, data?: unknown) {
				for (const handler of busHandlers.get(name) ?? []) {
					handler(data);
				}
			},
		},
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">) {
			commands.set(name, { name, sourceInfo: {} as RegisteredCommand["sourceInfo"], ...options });
		},
		registerTool(tool: ToolDefinition) {
			tools.set(tool.name, tool);
		},
		registerShortcut(key: string, options: { description: string; handler: (ctx: unknown) => Promise<void> }) {
			shortcuts.set(key, options);
		},
		registerFlag(name: string, options: { description: string; type: string }) {
			flags.set(name, options);
		},
		getFlag(name: string) {
			return flagValues.get(name);
		},
		appendEntry(type: string, data?: unknown) {
			entries.push({ type, data });
		},
		getActiveTools() {
			return [...activeTools];
		},
		setActiveTools(next: string[]) {
			activeTools = [...next];
		},
		getSettings() {
			return {};
		},
		sendMessage(message: unknown) {
			messages.push(message);
		},
		sendUserMessage(message: unknown) {
			messages.push(message);
		},
		registerMessageRenderer() {},
		registerToolRenderer() {},
	} as unknown as ExtensionAPI;

	return api;
}

/** A host autocomplete provider that proposes exactly `values`, for wrapping by an extension's factory. */
export function staticAutocompleteProvider(values: string[]): AutocompleteProvider {
	return {
		triggerCharacters: ["/"],
		async getSuggestions() {
			return { items: values.map((value) => ({ value, label: value })), prefix: "" };
		},
		applyCompletion(lines: string[]) {
			return { lines, cursorLine: 0, cursorCol: 0 };
		},
	};
}

/** Awaits `probe` becoming true, so fire-and-forget handlers (`void open…()`) can be observed. */
export async function waitFor(probe: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!probe()) {
		if (Date.now() > deadline) throw new Error("timed out waiting for condition");
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}
