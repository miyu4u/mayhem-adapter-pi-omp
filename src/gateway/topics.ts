import type { Args, Call, Context } from "./conversation";

const fields = {
	"topics.subscribe": { required: ["topic"], optional: ["mode", "start"] },
	"topics.publish": { required: ["topic", "payload_type", "payload"], optional: ["ttl_ms", "idempotency_key"] },
	"topics.read": { required: ["subscription_id"], optional: ["cursor", "limit", "include_acked", "wait_ms"] },
	"topics.ack": { required: ["subscription_id", "delivery_id", "stage"], optional: [] },
	"topics.unsubscribe": { required: ["subscription_id"], optional: [] },
} as const;

export const topicActions = Object.keys(fields) as (keyof typeof fields)[];

type Field = (typeof fields)[keyof typeof fields]["required" | "optional"][number];
export const topicArgKeys: Field[][] = Object.values(fields).flatMap(({ required, optional }) => {
	const variants: Field[][] = [[...required]];
	for (const key of optional) {
		const count = variants.length;
		for (let i = 0; i < count; i++) variants.push([...variants[i], key]);
	}
	return variants;
}).filter((keys, i, all) => all.findIndex(other =>
	other.length === keys.length && other.every((key, j) => key === keys[j])) === i);

type TopicInput = { action: keyof typeof fields; args: Args };

const retainedAcknowledgments = 200;

export function topicInput(input: unknown): input is TopicInput {
	if (typeof input !== "object" || input === null || !("action" in input) || !("args" in input) ||
		typeof input.action !== "string" || !Object.hasOwn(fields, input.action) || typeof input.args !== "object" ||
		input.args === null || Array.isArray(input.args) || Object.keys(input).length !== 2) return false;
	const args = input.args;
	const { required, optional }: { required: readonly string[]; optional: readonly string[] } =
		fields[input.action as keyof typeof fields];
	if (!required.every(key => Object.hasOwn(args, key)) ||
		!Object.keys(args).every(key => required.includes(key) || optional.includes(key))) return false;
	if (input.action !== "topics.ack") return true;
	// Stronger receipt stages require a host witness. Only the inbox receiver constructs one.
	return "subscription_id" in args && typeof args.subscription_id === "string" && !!args.subscription_id.trim() &&
		"delivery_id" in args && typeof args.delivery_id === "string" && !!args.delivery_id.trim() &&
		"stage" in args && args.stage === "delivered";
}

/** Read evidence belongs to one live binding and one subscription. */
export class TopicReader {
	private readonly seen = new Map<string, Set<string>>();
	private readonly acknowledged = new Map<string, string>();

	constructor(private readonly call: Call, private readonly binding: Context) {}

	async execute({ action, args }: TopicInput, signal: AbortSignal): Promise<Args> {
		const subscription = typeof args.subscription_id === "string" ? args.subscription_id : undefined;
		const delivery = typeof args.delivery_id === "string" ? args.delivery_id : undefined;
		if (action === "topics.ack" && !this.wasRead(subscription, delivery)) throw new Error("not_found");
		const result = await this.call("mayhem_ops", action, args, this.binding, signal);
		if (!subscription) return result;
		if (action === "topics.ack" && delivery) this.acknowledge(subscription, delivery);
		if (action === "topics.unsubscribe") this.forget(subscription);
		return result;
	}

	observe({ action, args }: TopicInput, result: Args) {
		if (action === "topics.read" && typeof args.subscription_id === "string") {
			this.remember(args.subscription_id, result.items);
		}
	}

	private wasRead(subscription?: string, delivery?: string) {
		if (!subscription || !delivery) return false;
		return this.seen.get(subscription)?.has(delivery) || this.acknowledged.get(delivery) === subscription;
	}

	private remember(subscription: string, items: unknown) {
		if (!Array.isArray(items)) return;
		const deliveries = this.seen.get(subscription) ?? new Set<string>();
		for (const item of items) {
			if (typeof item?.delivery_id === "string" && item.delivery_id) deliveries.add(item.delivery_id);
		}
		if (deliveries.size) this.seen.set(subscription, deliveries);
	}

	private acknowledge(subscription: string, delivery: string) {
		const deliveries = this.seen.get(subscription);
		deliveries?.delete(delivery);
		if (!deliveries?.size) this.seen.delete(subscription);
		// Keep recent duplicate ACKs usable without retaining completed deliveries for the life of a host.
		this.acknowledged.delete(delivery);
		this.acknowledged.set(delivery, subscription);
		if (this.acknowledged.size > retainedAcknowledgments) {
			const oldest = this.acknowledged.keys().next();
			if (!oldest.done) this.acknowledged.delete(oldest.value);
		}
	}

	private forget(subscription: string) {
		this.seen.delete(subscription);
		for (const [delivery, owner] of this.acknowledged) {
			if (owner === subscription) this.acknowledged.delete(delivery);
		}
	}
}
