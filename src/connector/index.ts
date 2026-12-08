import { McpAdapter } from "./adapter/mcp-adapter";
import type { MayhemAdapter } from "./adapter/interface";
import { McpClient } from "./mcp/client";
import { StreamableHttpTransport } from "./mcp/transports/streamable-http";

export { InboxItemTooLarge } from "./adapter/errors";
export type { MayhemAdapter } from "./adapter/interface";
export { McpError } from "./mcp/errors";

export function createMayhemAdapter(endpoint: string, tokenFile: string): MayhemAdapter {
	const transport = new StreamableHttpTransport(endpoint, tokenFile);
	const client = new McpClient(transport, { name: "mayhem-adapter-pi-omp", version: "0.1.0" });
	return new McpAdapter(client);
}
