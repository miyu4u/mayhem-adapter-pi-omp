// Editorial experiment only. Two native sessions get different pieces of a fictional release.
const builds = ["여울", "나루"];
const commands = ["기존탭닫기", "복사", "새링크열기", "붙여넣기", "저장"];
const original = "전환 전 문장";

export function preview(carryBuild, { build, typed, actions }) {
	if (!builds.includes(carryBuild) || !builds.includes(build) || typeof typed !== "string"
		|| !typed.trim() || typed.length > 120 || !Array.isArray(actions) || actions.length > 10
		|| actions.some(action => !commands.includes(action))) throw Error("미리보기 입력을 확인하세요.");
	let oldOpen = true, newTab = null, clipboard = null, saved = original;
	const frames = [];
	for (const action of actions) {
		switch (action) {
			case "기존탭닫기": oldOpen = false; break;
			case "복사": if (oldOpen) clipboard = typed; break;
			case "새링크열기": newTab = build === carryBuild && oldOpen ? typed : saved; break;
			case "붙여넣기": if (newTab !== null && clipboard !== null) newTab = clipboard; break;
			case "저장": if (newTab !== null) saved = newTab; break;
		}
		frames.push({ action, oldOpen, newTab, saved });
	}
	return { build, typed, frames, saved };
}

export default function register(api) {
	const station = process.env.LILAC_STATION;
	const result = data => ({ content: [{ type: "text", text: JSON.stringify(data) }], details: {} });
	if (station === "case") {
		const typed = process.env.LILAC_EXAMPLE;
		if (!typed) throw Error("상담 사례 누락");
		api.registerTool({
			name: "lilac_case", label: "라일락 고객 상담", loadMode: "essential",
			description: "이번 출시 공지에 딸린 고객 상담 한 건의 원문과 작성 중이던 문장을 읽습니다.",
			parameters: api.arktype({}),
			execute: async () => result({ typed, customer: `기존 링크에서 “${typed}”라고 고치다가 새 링크를 받았습니다. 여울판과 나루판 각각에서 이 문장을 그대로 저장하는 가장 짧은 순서는 무엇인가요? 탭을 닫으라는 안내대로 해도 되나요?` }),
		});
	} else if (station === "preview") {
		const carry = process.env.LILAC_CARRY;
		if (!builds.includes(carry)) throw Error("미리보기 빌드 누락");
		api.registerTool({
			name: "lilac_preview", label: "라일락 화면 미리보기", loadMode: "essential",
			description: `라일락 노트의 두 출시 빌드에서 지정한 화면 조작을 재생합니다. 기존 탭에 typed가 입력된 상태에서 시작합니다. build: ${builds.join(" / ")}. actions: ${commands.join(", ")}. 각 프레임과 최종 저장 문장을 반환합니다. 매 호출은 새 화면입니다.`,
			parameters: api.arktype({ build: "'여울' | '나루'", typed: "string", actions: "string[]" }),
			execute: async (_id, args) => result(preview(carry, args)),
		});
	}
}
