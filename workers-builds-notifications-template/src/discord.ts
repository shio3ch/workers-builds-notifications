import { fetchCommitStats } from "./github";
import { getBuildStatus, getCommitUrl, getDashboardUrl } from "./helpers";
import type { CloudflareEvent, Env } from "./types";

const FIELD_VALUE_LIMIT = 1024;

function commitSubject(message?: string): string {
	if (typeof message !== "string") return "";
	const subject = message.split(/[\r\n\u2028\u2029]/, 1)[0].trim();
	if (subject.length <= FIELD_VALUE_LIMIT) return subject;

	// Leave room for the ellipsis and avoid cutting a surrogate pair in half.
	return (
		subject.slice(0, FIELD_VALUE_LIMIT - 1).replace(/[\uD800-\uDBFF]$/, "") +
		"…"
	);
}

function duration(start: number, end: number): string | undefined {
	if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return;
	const seconds = Math.round((end - start) / 1000);
	const minutes = Math.floor(seconds / 60);
	return (minutes ? minutes + "分" : "") + (seconds % 60) + "秒";
}

function gameUrl(event: CloudflareEvent, env: Env): string | undefined {
	const name = event.source?.workerName;
	if (!name || event.payload.buildTriggerMetadata?.branch !== "main") return;
	const configured = env[`GAME_URL_${name.toUpperCase().replaceAll("-", "_")}`];
	if (!configured) return;
	try {
		const url = new URL(configured);
		if (
			url.protocol === "https:" &&
			!url.username &&
			!url.password &&
			!url.search &&
			!url.hash &&
			!/[()]/.test(url.href) &&
			url.href.length <= 512
		)
			return url.href;
	} catch {
		// Invalid optional links should never prevent delivery.
	}
}

export async function sendDiscordNotification(
	webhook: string,
	event: CloudflareEvent,
	env: Env,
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
	const success = status.isSucceeded && !status.isCancelled;
	const logs = getDashboardUrl(event);
	let footer;
	if (meta?.branch) {
		fields.push({
			name: "ブランチ",
			value: meta.branch.slice(0, 256),
			inline: true,
		});
	}
	if (meta?.commitHash) {
		const hash = meta.commitHash.slice(0, 7);
		const commitUrl = success ? getCommitUrl(event) : null;
		const link = `[${hash}](${commitUrl})`;
		fields.push({
			name: "コミット",
			value:
				commitUrl &&
				!/[()\s]/.test(commitUrl) &&
				link.length <= FIELD_VALUE_LIMIT
					? link
					: hash,
			inline: true,
		});
	}
	if (success) {
		const end = Date.parse(event.payload.stoppedAt ?? "");
		const elapsed = duration(Date.parse(event.payload.createdAt), end);
		if (elapsed)
			fields.push({ name: "所要時間", value: elapsed, inline: true });
		if (Number.isFinite(end)) {
			footer = {
				text:
					new Date(end).toLocaleString("ja-JP", {
						timeZone: "Asia/Tokyo",
						year: "numeric",
						month: "2-digit",
						day: "2-digit",
						hour: "2-digit",
						minute: "2-digit",
						hourCycle: "h23",
					}) + " JST",
			};
		}
		const subject = commitSubject(meta?.commitMessage);
		if (subject) {
			fields.push({
				name: "コミットメッセージ",
				value: subject,
				inline: false,
			});
		}
		const stats = await fetchCommitStats(meta, env.GITHUB_TOKEN);
		if (stats) {
			fields.push({
				name: "変更内容",
				value: `📁 ${stats.changedFilesIfAvailable}ファイル　🟢 +${stats.additions}　🔴 -${stats.deletions}`,
				inline: false,
			});
		}
		const game = gameUrl(event, env);
		const links = [];
		if (game) links.push(`🌐 [ゲームを開く](${game})`);
		if (logs) links.push(`📋 [ビルドログ](${logs})`);
		if (links.length)
			fields.push({
				name: "\u200b",
				value: links.join("　｜　"),
				inline: false,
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
					url: logs ?? undefined,
					footer,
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
