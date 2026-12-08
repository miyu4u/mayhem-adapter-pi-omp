import type { ExtensionAPI as PiAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI as OmpAPI } from "@oh-my-pi/pi-coding-agent";
import { registerOmp, registerPi } from "./surface";

function hasArkType(pi: OmpAPI | PiAPI): pi is OmpAPI {
	return typeof Reflect.get(pi, "arktype") === "function";
}

export default function mayhemExtension(pi: OmpAPI | PiAPI) {
	if (hasArkType(pi)) registerOmp(pi);
	else registerPi(pi);
}
