import { getBuildStatus, getDashboardUrl } from "./helpers";
import type { CloudflareEvent } from "./types";

export async function sendDiscordNotification(
	webhook: string,
	event: CloudflareEvent,
): Promise<void> {
	const status = getBuildStatus(event);
	const result = status.isCancelled
		? { label: "キャンセル", color: 0xf3b43f }
		: status.isFailed
			? { label: "失敗", color: 0xd74748 }
			: status.isSucceeded
				? { label: "成功", color: 0x23956a }
				: null;
	if (!result) return;

	const url = new URL(webhook);
	if (
		url.protocol !== "https:" ||
		!["discord.com", "discordapp.com"].includes(url.host) ||
		!/^\/api\/(v\d+\/)?webhooks\/\d+\/[\w-]+(\/slack)?\/?$/.test(url.pathname)
	) {
		throw new Error("Invalid Discord webhook configuration");
	}
	url.pathname = url.pathname.replace(/(\/slack)?\/?$/, "");
	url.searchParams.set("wait", "true");

	const meta = event.payload.buildTriggerMetadata;
	const worker = event.source?.workerName || meta?.repoName || "Worker";
	const fields = [];
	if (meta?.branch) {
		fields.push({
			name: "ブランチ",
			value: meta.branch.slice(0, 256),
			inline: true,
		});
	}
	if (meta?.commitHash) {
		fields.push({
			name: "コミット",
			value: meta.commitHash.slice(0, 7),
			inline: true,
		});
	}

	// Link to authenticated logs instead of forwarding their contents.
	const response = await fetch(url, {
		method: "POST",
		// This compatibility date rejects "error". Reject 3xx via response.ok below.
		redirect: "manual",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			allowed_mentions: { parse: [] },
			embeds: [
				{
					title: worker.slice(0, 200) + " ｜ ビルド" + result.label,
					url: getDashboardUrl(event) ?? undefined,
					color: result.color,
					fields,
				},
			],
		}),
	});
	if (!response.ok) {
		throw new Error("Discord delivery failed (HTTP " + response.status + ")");
	}
}
