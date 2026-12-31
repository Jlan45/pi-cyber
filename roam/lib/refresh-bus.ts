// Tiny synchronous pub/sub used to trigger thingHarness part refreshes when MCP pool contents change.

export class RefreshBus {
	private readonly listeners = new Set<() => void>();

	emit(): void {
		for (const fn of [...this.listeners]) fn();
	}

	subscribe = (refresh: () => void): (() => void) => {
		this.listeners.add(refresh);
		return () => this.listeners.delete(refresh);
	};
}
