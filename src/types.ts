declare const opaqueBrand: unique symbol;

export type Opaque<Value, Brand extends PropertyKey> = Value & { readonly [opaqueBrand]: Brand };

export type ID<Brand extends PropertyKey> = Opaque<string, Brand>;

export type NativeSessionId = ID<"NativeSession">;
export type MayhemSessionId = ID<"MayhemSession">;
export type HostAgentId = ID<"HostAgent">;
export type ToolCallId = ID<"ToolCall">;
export type RequestId = ID<"Request">;
export type JournalEntryId = ID<"JournalEntry">;
export type ModelResponseId = ID<"ModelResponse">;
