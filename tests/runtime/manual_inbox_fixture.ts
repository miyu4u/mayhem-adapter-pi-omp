import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import mayhemExtension from "../../src/main";

type Host = Parameters<typeof mayhemExtension>[0];
interface InboxTool {
	name: string;
	execute(id: string, input: { action: "inbox"; args: { cursor?: string } }, signal: undefined, update: undefined,
		ctx: unknown): Promise<{ details: unknown }>;
}

export default function fixture(host: Host) {
	let inbox: InboxTool | undefined;
	mayhemExtension(new Proxy(host, {
		get(target, property, receiver) {
			if (property === "registerTool") return (tool: InboxTool) => {
				if (tool.name === "mayhem") inbox = tool;
				Reflect.apply(target.registerTool, target, [tool]);
			};
			return Reflect.get(target, property, receiver);
		},
	}));
	host.registerCommand("fixture-inbox", {
		description: "Call the registered inbox tool from a native command without a provider turn",
		async handler(command, ctx) {
			if (!inbox) throw new Error("fixture_inbox_tool_missing");
			const args = command.trim() === "first" ? {} : { cursor: "explicit-probe" };
			const result = await inbox.execute("fixture-inbox", { action: "inbox", args },
				undefined, undefined, ctx);
			await writeFile(join(homedir(), "fixture-inbox-result.json"), JSON.stringify(result.details), { mode: 0o600 });
		},
	});
}
