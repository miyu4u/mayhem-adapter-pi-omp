import assert from "node:assert/strict";
import test from "node:test";
import { preview } from "./lilac_preview.mjs";

const builds = ["여울", "나루"];
const commands = ["기존탭닫기", "복사", "새링크열기", "붙여넣기", "저장"];
const byLink = ["새링크열기", "저장"];
const byCopy = ["복사", "새링크열기", "붙여넣기", "저장"];
const typed = "마감은 금요일";
for (const carry of builds) {
	test(`${carry}판에서만 열린 탭의 작성 내용이 새 링크로 넘어간다`, () => {
		for (const build of builds) {
			const saved = actions => preview(carry, { build, typed, actions }).saved;
			assert.notEqual(saved(["기존탭닫기", ...byLink]), typed);
			assert.equal(saved(byLink) === typed, build === carry);
			assert.equal(saved(byCopy), typed);
			// Try every shorter procedure, not just the editor's two suggestions.
			const shortest = build === carry ? byLink : byCopy;
			let level = [[]];
			for (let n = 0; n < shortest.length; n++) {
				assert.ok(level.every(path => saved(path) !== typed));
				level = level.flatMap(path => commands.map(cmd => [...path, cmd]));
			}
			assert.equal(saved(shortest), typed);
		}
	});
}
