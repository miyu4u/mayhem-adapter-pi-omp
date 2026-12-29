export type MayhemTool = "mayhem" | "mayhem_ops";
export type ActionFields = Record<string, unknown>;

export interface MayhemAdapter {
	/** Runs `beforeSend` synchronously before each tool POST, including a legacy retry. False or a throw cancels that POST. */
	call(
		name: MayhemTool,
		action: string,
		args: ActionFields,
		context: ActionFields,
		signal?: AbortSignal,
		dispatch?: AbortSignal,
		beforeSend?: () => boolean,
	): Promise<ActionFields>;
	supportsInboxWait(signal: AbortSignal): Promise<boolean>;
	resetSession(): void;
}
