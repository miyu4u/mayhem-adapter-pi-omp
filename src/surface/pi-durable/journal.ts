import { durableDriver, durableEntryColumns, durableRootId } from "../../config";
import { asRecord } from "../../validation";
import { assertSnapshot, isActiveAssistant, isDurableId, parseSnapshotRecord } from "./validation";

type Bind = string | number;
interface Statement {
	get(...params: Bind[]): unknown;
	iterate(...params: Bind[]): Iterable<unknown>;
}
interface Connection {
	query(sql: string): Statement;
	exec(sql: string): unknown;
	close(): void;
}
export type OpenDurableJournal = (file: string) => Connection;

export type DurableEntry = { id: number; head: number | null; kind: string; record: Record<string, unknown> };
export type DurableSubmission =
	| { type: "write"; status: "done"; entry: number }
	| { type: "input"; status: "placed"; entry: number }
	| { type: "input"; status: "done"; entry: number; answer: number };
type Edit = { action: "omit" } | { action: "replace"; row: number; index: number };

function entryRow(value: unknown): DurableEntry {
	const row = asRecord(value);
	assertSnapshot(row && row.conversation_id === durableRootId);
	assertSnapshot(isDurableId(row.id));
	assertSnapshot(row.head === null || (isDurableId(row.head) && row.head <= row.id));

	const record = parseSnapshotRecord(row.record);
	assertSnapshot(record.id === row.id && record.conversationId === durableRootId);
	assertSnapshot(record.head === (row.head ?? undefined));
	assertSnapshot(typeof record.kind === "string" && record.kind.length > 0);
	assertSnapshot(record.model === undefined || Array.isArray(record.model));
	assertSnapshot(record.edits === undefined || Array.isArray(record.edits));
	return { id: row.id, head: row.head, kind: record.kind, record };
}

/** One validated root snapshot. Use synchronously, and do not retain rows across snapshots. */
export class DurableSnapshot {
	readonly tip: number | null;
	readonly head: number | null;
	private readonly headMarkerId: number | null;
	private edits: Map<number, Edit> | undefined;

	constructor(
		private readonly db: Connection,
		private readonly signal: AbortSignal,
	) {
		const version = asRecord(db.query("SELECT singleton, version FROM durable_schema WHERE singleton = ?").get(1));
		assertSnapshot(version?.singleton === 1 && version.version === 3);
		const conversation = asRecord(
			db
				.query("SELECT id, owner_conversation_id, owner_task_id, record FROM conversations WHERE id = ?")
				.get(durableRootId),
		);
		assertSnapshot(
			conversation?.id === durableRootId &&
				conversation.owner_conversation_id === null &&
				conversation.owner_task_id === null,
		);
		const record = parseSnapshotRecord(conversation.record);
		assertSnapshot(record.id === durableRootId && record.owner === undefined && record.parent === undefined);
		const tip = db
			.query(`SELECT ${durableEntryColumns} FROM entries WHERE conversation_id = ? ORDER BY id DESC LIMIT 1`)
			.get(durableRootId);
		this.tip = tip == null ? null : entryRow(tip).id;
		const markerRow = db
			.query(
				`SELECT ${durableEntryColumns} FROM entries WHERE conversation_id = ? AND head IS NOT NULL ORDER BY id DESC LIMIT 1`,
			)
			.get(durableRootId);
		const marker = markerRow == null ? null : entryRow(markerRow);
		this.head = marker?.head ?? null;
		this.headMarkerId = marker?.id ?? null;
		if (this.head !== null) {
			assertSnapshot(this.entry(this.head));
		}
	}

	entry(id: number): DurableEntry | undefined {
		this.signal.throwIfAborted();
		assertSnapshot(isDurableId(id));
		const row = this.db
			.query(`SELECT ${durableEntryColumns} FROM entries WHERE id = ? AND conversation_id = ?`)
			.get(id, durableRootId);
		return row == null ? undefined : entryRow(row);
	}

	submission(requestId: string): DurableSubmission | undefined {
		this.signal.throwIfAborted();
		const rows = Array.from(
			this.db
				.query(
					`SELECT id, conversation_id, request_id, status, record FROM submissions
			WHERE conversation_id = ? AND request_id = ? LIMIT 2`,
				)
				.iterate(durableRootId, requestId),
		);
		if (!rows.length) {
			return undefined;
		}
		assertSnapshot(rows.length === 1);
		const row = asRecord(rows[0]);
		assertSnapshot(row && isDurableId(row.id));
		assertSnapshot(row.conversation_id === durableRootId && row.request_id === requestId);

		const record = parseSnapshotRecord(row.record);
		assertSnapshot(record.id === row.id && record.conversationId === durableRootId);
		assertSnapshot(record.requestId === requestId && record.status === row.status);
		const { type, status, entry, answer } = record;
		assertSnapshot(isDurableId(entry) && this.tip !== null && entry <= this.tip);
		assertSnapshot(this.entry(entry));

		if (type === "write") {
			assertSnapshot(status === "done" && answer === undefined);
			return { type, status, entry };
		}
		assertSnapshot(type === "input");
		if (status === "placed") {
			assertSnapshot(answer === undefined);
			return { type, status, entry };
		}
		assertSnapshot(status === "done" && isDurableId(answer));
		assertSnapshot(answer > entry && answer <= this.tip && this.entry(answer));
		return { type, status, entry, answer };
	}

	private *range(min: number, max: number, filter: string, ...params: Bind[]): Iterable<DurableEntry> {
		this.signal.throwIfAborted();
		if (this.tip === null || min > max || min > this.tip) {
			return;
		}
		const rows = this.db
			.query(
				`SELECT ${durableEntryColumns} FROM entries WHERE conversation_id = ? AND id BETWEEN ? AND ?
			${filter} ORDER BY id`,
			)
			.iterate(durableRootId, min, Math.min(max, this.tip), ...params);
		for (const row of rows) {
			this.signal.throwIfAborted();
			yield entryRow(row);
		}
	}

	entries(min: number, max: number, kind?: string): Iterable<DurableEntry> {
		return kind === undefined
			? this.range(min, max, "")
			: this.range(min, max, "AND json_extract(record, '$.kind') = ?", kind);
	}

	hasDialogueThrough(max: number): boolean {
		const filter = "AND json_extract(record, '$.kind') IN ('pi.user', 'pi.assistant')";
		for (const _ of this.range(1, max, filter)) {
			return true;
		}
		return false;
	}

	private readEdits(tip: number): Map<number, Edit> {
		const edits = new Map<number, Edit>();
		const rows = this.range(this.head ?? 1, tip, "AND json_type(record, '$.edits') IS NOT NULL");
		for (const row of rows) {
			assertSnapshot(Array.isArray(row.record.edits));
			for (const [index, raw] of row.record.edits.entries()) {
				const edit = asRecord(raw);
				assertSnapshot(edit && isDurableId(edit.target) && edit.target < row.id);
				if (edit.action === "omit") {
					assertSnapshot(edit.messages === undefined);
					edits.set(edit.target, { action: "omit" });
					continue;
				}
				assertSnapshot(edit.action === "replace" && Array.isArray(edit.messages));
				edits.set(edit.target, { action: "replace", row: row.id, index });
			}
		}
		return edits;
	}

	activeModel(entry: DurableEntry): readonly unknown[] | undefined {
		this.signal.throwIfAborted();
		if (this.tip === null || entry.id > this.tip || entry.id < (this.head ?? 1)) {
			return;
		}
		if (entry.head !== null && entry.id !== this.headMarkerId) {
			return;
		}
		this.edits ??= this.readEdits(this.tip);
		const edit = this.edits.get(entry.id);
		if (edit?.action === "omit") {
			return;
		}
		let model = entry.record.model;
		if (edit?.action === "replace") {
			const replacements = this.entry(edit.row)?.record.edits;
			assertSnapshot(Array.isArray(replacements));
			model = asRecord(replacements[edit.index])?.messages;
			assertSnapshot(Array.isArray(model));
		}
		assertSnapshot(model === undefined || Array.isArray(model));
		return (model ?? []).filter(raw => {
			const message = asRecord(raw);
			assertSnapshot(message && typeof message.role === "string");
			return message.role !== "assistant" || isActiveAssistant(message);
		});
	}
}

interface SnapshotBounds {
	older: number | null;
	latest: number | null;
}

export class PiDurableJournal {
	private openConnection?: OpenDurableJournal;

	constructor(private readonly file: string) {}

	async load(): Promise<OpenDurableJournal> {
		this.openConnection ??= await PiDurableJournal.driver();
		return this.openConnection;
	}

	async inspect<T>(
		current: () => SnapshotBounds | null,
		signal: AbortSignal,
		read: (snapshot: DurableSnapshot) => T,
	): Promise<T | null> {
		try {
			if (!current() || signal.aborted) {
				return null;
			}
			if (!this.openConnection) {
				await this.load();
			}
			return this.snapshot(current, signal, read);
		} catch {
			return null;
		}
	}

	snapshot<T>(
		current: () => SnapshotBounds | null,
		signal: AbortSignal,
		read: (snapshot: DurableSnapshot) => T,
	): T | null {
		try {
			const before = current();
			if (!this.openConnection || !before || signal.aborted) {
				return null;
			}
			const result = this.read(signal, journal => {
				if (journal.tip !== before.latest || (before.older !== null && !journal.entry(before.older))) {
					return null;
				}
				return read(journal);
			});
			return !signal.aborted && current()?.latest === before.latest ? result : null;
		} catch {
			return null;
		}
	}

	read<T>(signal: AbortSignal, read: (snapshot: DurableSnapshot) => T): T {
		signal.throwIfAborted();
		const { openConnection } = this;
		if (!openConnection) {
			throw new Error("Durable SQLite driver is not loaded");
		}
		const db = openConnection(this.file);
		try {
			db.exec("BEGIN");
			try {
				const result = read(new DurableSnapshot(db, signal));
				signal.throwIfAborted();
				db.exec("COMMIT");
				return result;
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		} finally {
			db.close();
		}
	}

	private static driver(): Promise<OpenDurableJournal> {
		if (!durableDriver.opening) {
			durableDriver.opening = PiDurableJournal.loadDriver().catch((error: unknown) => {
				durableDriver.opening = undefined;
				throw error;
			});
		}
		return durableDriver.opening;
	}

	/** Do not evaluate the other runtime's built-in, or load either driver for JSONL. */
	private static async loadDriver(): Promise<OpenDurableJournal> {
		if (typeof Bun !== "undefined") {
			const { Database } = await import("bun:sqlite");
			return file => new Database(file, { readonly: true });
		}
		const { DatabaseSync } = await import("node:sqlite");
		return file => {
			const db = new DatabaseSync(file, { readOnly: true });
			return { query: sql => db.prepare(sql), exec: sql => db.exec(sql), close: () => db.close() };
		};
	}
}
