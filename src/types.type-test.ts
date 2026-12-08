import type { HostAgentId, JournalEntryId, MayhemSessionId, ModelResponseId, NativeSessionId, RequestId, ToolCallId } from "./types";

type Brands = {
	agent: HostAgentId;
	journalEntry: JournalEntryId;
	mayhemSession: MayhemSessionId;
	modelResponse: ModelResponseId;
	nativeSession: NativeSessionId;
	request: RequestId;
	toolCall: ToolCallId;
};
type DistinctBrands = {
	[Kind in keyof Brands]: Extract<Brands[Kind], Brands[Exclude<keyof Brands, Kind>]> extends never ? true : false;
}[keyof Brands];
type AdapterId = Brands[keyof Brands];
type Assert<Condition extends true> = Condition;

export type IDsAreStrings = Assert<AdapterId extends string ? true : false>;
export type RawStringsRequireABrand = Assert<string extends AdapterId ? false : true>;
export type IDBrandsAreDisjoint = Assert<DistinctBrands>;
