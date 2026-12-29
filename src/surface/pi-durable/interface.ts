import type { SurfaceContext } from "../interface";

type InboxEntry = {
	readonly kind: string;
	readonly data: Record<string, string | number | boolean | null | Record<string, string>>;
};

/** The part of Durable's submission API needed by the adapter; the host owns admission. */
export type DurableDraft =
	| {
			readonly type: "input";
			readonly requestId: string;
			readonly content: string;
			readonly entry: InboxEntry;
			readonly whenBusy: "followUp";
			readonly onAbort: "keep";
	  }
	| {
			readonly type: "write";
			readonly requestId: string;
			readonly entry: InboxEntry & {
				readonly model?: readonly {
					readonly role: "user";
					readonly content: string;
					readonly timestamp: number;
				}[];
			};
	  };

export interface DurableSessionV1 {
	readonly version: 1;
	readonly file: string;
	readonly conversationId: number;
	isActive(): boolean;
	submit(draft: DurableDraft, signal: AbortSignal): Promise<unknown>;
	onToolResultCommitted?(listener: (event: { entryId: number; toolName: string }) => void): () => void;
}

export interface DurableBranchContext extends SurfaceContext {
	readonly durableSession: DurableSessionV1;
}
