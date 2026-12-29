export function context(id: string) {
	return {
		isIdle: () => true,
		sessionManager: {
			getSessionId: () => id,
			getSessionFile: () => undefined,
			getLeafId: () => null,
			getBranch: () => [],
		},
	};
}
