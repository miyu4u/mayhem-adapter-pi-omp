export type MayhemTool = "mayhem" | "mayhem_ops";
export type ActionFields = Record<string, unknown>;

export interface MayhemAdapter {
	call(name: MayhemTool, action: string, args: ActionFields, context: ActionFields,
		signal?: AbortSignal, dispatch?: AbortSignal): Promise<ActionFields>;
	supportsInboxWait(signal: AbortSignal): Promise<boolean>;
	resetSession(): void;
}
