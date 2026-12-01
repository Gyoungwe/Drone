import type { PermissionRequest } from "@drone/shared";
import { describe, expect, it } from "vitest";
import { PermissionGate } from "../src/permissions/gate";

function makeGate(requests: PermissionRequest[] = []) {
	const gate = new PermissionGate((req) => requests.push(req));
	gate.bindSession("s1");
	return { gate, requests };
}

describe("PermissionGate", () => {
	it("发出 permission_request 并等待应答", async () => {
		const { gate, requests } = makeGate();

		const promise = gate.confirm("运行 bash?", "rm -rf /");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toMatchObject({ title: "运行 bash?", kind: "other" });

		gate.respond(requests[0].id, "allow");
		await expect(promise).resolves.toBe(true);
	});

	it("meta 透传：kind/sessionOnly 进请求载荷，getRequest 供持久化定位", async () => {
		const { gate, requests } = makeGate();
		const promise = gate.confirm("bash: rm -rf build", "rm -rf build", {
			kind: "command",
			sessionOnly: true,
		});
		expect(requests[0]).toMatchObject({ kind: "command", sessionOnly: true });
		expect(gate.getRequest(requests[0].id)).toEqual({
			title: "bash: rm -rf build",
			meta: { kind: "command", sessionOnly: true },
		});
		expect(gate.getSessionId()).toBe("s1");
		gate.respond(requests[0].id, "allow");
		await expect(promise).resolves.toBe(true);
		expect(gate.getRequest(requests[0].id)).toBeUndefined();
	});

	it("只这一次：不记住，同标题下次照问", async () => {
		const { gate, requests } = makeGate();
		const first = gate.confirm("bash: git push*", "git push");
		gate.respond(requests[0].id, "allow");
		await expect(first).resolves.toBe(true);
		void gate.confirm("bash: git push*", "git push");
		expect(requests).toHaveLength(2);
	});

	it("deny 返回 false", async () => {
		const { gate, requests } = makeGate();
		const promise = gate.confirm("x", "y");
		gate.respond(requests[0].id, "deny");
		await expect(promise).resolves.toBe(false);
	});

	it("allowAlways 记住 title，后续自动通过", async () => {
		const { gate, requests } = makeGate();

		const first = gate.confirm("bash", "cmd");
		gate.respond(requests[0].id, "allowAlways");
		await expect(first).resolves.toBe(true);

		// 同一 title 直接通过，不再产生请求
		await expect(gate.confirm("bash", "cmd2")).resolves.toBe(true);
		expect(requests).toHaveLength(1);

		// 不同 title 仍需确认
		const other = gate.confirm("edit", "file");
		expect(requests).toHaveLength(2);
		gate.respond(requests[1].id, "allow");
		await expect(other).resolves.toBe(true);
	});

	it("dispose 时未决请求全部拒绝", async () => {
		const { gate, requests } = makeGate();
		const promise = gate.confirm("x", "y");
		gate.dispose();
		await expect(promise).resolves.toBe(false);
		expect(requests).toHaveLength(1);
	});

	it("本会话：同标题本会话内不再问（含排队中的同标题请求），别的标题照问；关会话（dispose）后失效", async () => {
		const { gate, requests } = makeGate();
		const first = gate.confirm("bash: git push*", "git push");
		const sameQueued = gate.confirm("bash: git push*", "git push origin");
		const otherQueued = gate.confirm("edit: /x/*", "/x/b");
		expect(requests).toHaveLength(3);

		gate.respond(requests[0].id, "allowSession");
		await expect(first).resolves.toBe(true);
		await expect(sameQueued).resolves.toBe(true);
		expect(gate.listPending().map((r) => r.title)).toEqual(["edit: /x/*"]);
		await expect(gate.confirm("bash: git push*", "git push -f")).resolves.toBe(true);
		expect(requests).toHaveLength(3);
		gate.respond(requests[2].id, "deny");
		await expect(otherQueued).resolves.toBe(false);

		// 一轮运行结束不影响本会话记法；关会话后的新门控重新问
		gate.dispose();
		void gate.confirm("bash: git push*", "git push");
		expect(requests).toHaveLength(4);
	});

	it("bot 定义确认（explicit）：任何记法都不记住，也不被同标题记忆跳过", async () => {
		const { gate, requests } = makeGate();
		for (const answer of ["allowSession", "allowAlways"] as const) {
			const asked = gate.confirm("Run bot x", "body", { kind: "bot-definition", explicit: true });
			gate.respond(requests.at(-1)?.id ?? "", answer);
			await expect(asked).resolves.toBe(true);
		}
		void gate.confirm("Run bot x", "body", { kind: "bot-definition", explicit: true });
		expect(requests).toHaveLength(3);
		// 普通请求的同标题记忆也放不过 explicit 请求
		const plain = gate.confirm("Run bot y", "body");
		gate.respond(requests[3].id, "allowSession");
		await plain;
		void gate.confirm("Run bot y", "body", { kind: "bot-definition", explicit: true });
		expect(requests).toHaveLength(5);
	});

	it("dispose 时未决请求全部拒绝（原用例）", async () => {
		const { gate, requests } = makeGate();
		const promise = gate.confirm("x", "y");
		gate.dispose();
		await expect(promise).resolves.toBe(false);
		expect(requests).toHaveLength(1);
	});
});
