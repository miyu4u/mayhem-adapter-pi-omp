import type { ExtensionAPI as PiAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI as OmpAPI } from "@oh-my-pi/pi-coding-agent";
import { OmpExtension, PiExtension } from "./surface";

function hasArkType(pi: OmpAPI | PiAPI): pi is OmpAPI {
	return typeof Reflect.get(pi, "arktype") === "function";
}

export default function mayhemExtension(host: OmpAPI | PiAPI) {
	const extension = hasArkType(host) ? new OmpExtension(host) : new PiExtension(host);
	extension.register();
}
