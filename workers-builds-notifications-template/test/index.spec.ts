import { env, createMessageBatch } from "cloudflare:test";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import worker from "../src/index";
import type { CloudflareEvent } from "../src/types";
import { extractBuildError } from "../src/helpers";

// =============================================================================
// UNIT TESTS: Helper Functions
// =============================================================================

describe("Helper Functions", () => {
	describe("extractBuildError", () => {
		it("should extract first error and ignore subsequent errors", () => {
			const logs = [
				"Installing dependencies...",
				'✘ [ERROR] Could not resolve "missing-module"',
				"    at /src/index.ts:10:5", // Stack trace - should be skipped
				"✘ [ERROR] Second error",
			];
			const error = extractBuildError(logs);
			expect(error).toContain("Could not resolve");
			expect(error).not.toContain("Second error");
		});

		it("should return fallback message for empty logs", () => {
			expect(extractBuildError([])).toBe("No logs available");
		});

		it("should skip metadata lines when extracting errors", () => {
			const logs = [
				"Total Upload: 100 KiB",
				"Worker Startup Time: 5ms",
				"✘ [ERROR] Actual error here",
			];
			expect(extractBuildError(logs)).toContain("Actual error here");
		});
	});
});

// =============================================================================
// TEST HELPERS
// =============================================================================

function createMockEvent(
	overrides: Partial<CloudflareEvent> = {},
): CloudflareEvent {
	return {
		type: "cf.workersBuilds.worker.build.succeeded",
		source: {
			type: "workersBuilds.worker",
			workerName: "test-worker",
		},
		payload: {
			buildUuid: "build-12345678-90ab-cdef-1234-567890abcdef",
			status: "stopped",
			buildOutcome: "success",
			createdAt: "2025-05-01T02:48:57.132Z",
			stoppedAt: "2025-05-01T02:50:15.132Z",
			buildTriggerMetadata: {
				buildTriggerSource: "push_event",
				branch: "main",
				commitHash: "abc123def456",
				commitMessage: "Fix bug in authentication",
				author: "developer@example.com",
				buildCommand: "npm run build",
				deployCommand: "npm run deploy",
				rootDirectory: "/",
				repoName: "test-worker-repo",
				providerAccountName: "cloudflare",
				providerType: "github",
			},
		},
		metadata: {
			accountId: "test-account-id",
			eventSubscriptionId: "sub-123",
			eventSchemaVersion: 1,
			eventTimestamp: "2025-05-01T02:48:57.132Z",
		},
		...overrides,
	};
}

function createQueueMessage(
	event: CloudflareEvent,
): ServiceBindingQueueMessage<CloudflareEvent> {
	return {
		id: crypto.randomUUID(),
		timestamp: new Date(),
		attempts: 1,
		body: event,
	};
}

// =============================================================================
// INTEGRATION TESTS
// =============================================================================

describe("Workers Builds Notifications", () => {
	const originalFetch = globalThis.fetch;
	let fetchCalls: Array<{ url: string; init?: RequestInit }>;
	let slackPayloads: any[];

	beforeEach(() => {
		fetchCalls = [];
		slackPayloads = [];
	});

	afterEach(() => {
		globalThis.fetch = originalFetch;
		vi.restoreAllMocks();
	});

	function mockFetch(
		handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
	) {
		globalThis.fetch = async (
			input: RequestInfo | URL,
			init?: RequestInit,
		): Promise<Response> => {
			const url = input.toString();
			fetchCalls.push({ url, init });

			// Capture Slack payloads for assertions
			if (url.includes("hooks.slack.com") && init?.body) {
				slackPayloads.push(JSON.parse(init.body as string));
			}

			return handler(url, init);
		};
	}

	describe("Discord", () => {
		const discord = "https://discord.com/api/webhooks/123/test-token";

		it.each([
			["succeeded", "成功"],
			["failed", "失敗"],
			["canceled", "キャンセル"],
		])("reports %s with a link and no log content", async (outcome, label) => {
			mockFetch(() => new Response("{}"));
			const event = createMockEvent({
				type: "cf.workersBuilds.worker.build." + outcome,
			});
			event.payload.buildTriggerMetadata!.commitMessage =
				"feature: 戦闘背景を追加\r\n\r\n本文は表示しない";
			const batch = createMessageBatch("builds-event-subscriptions", [
				createQueueMessage(event),
			]);
			await worker.queue(batch, { ...env, DISCORD_WEBHOOK_URL: discord });
			expect(fetchCalls).toHaveLength(1);
			expect(fetchCalls[0].url).toBe(discord + "?wait=true");
			// The fetch mock bypasses workerd's validation of RequestInit.
			const request = new Request(fetchCalls[0].url, fetchCalls[0].init);
			expect(request.redirect).toBe("manual");
			const body = JSON.parse(fetchCalls[0].init?.body as string);
			expect(body.allowed_mentions.parse).toEqual([]);
			expect(body.embeds[0].title).toContain(label);
			expect(body.embeds[0].url).toContain(event.payload.buildUuid);
			expect(JSON.stringify(body)).toContain("abc123d");
			expect(JSON.stringify(body)).not.toContain("developer@example.com");
			expect(JSON.stringify(body)).not.toContain("本文は表示しない");
			if (outcome === "succeeded") {
				expect(body.embeds[0].fields[3]).toEqual({
					name: "コミットメッセージ",
					value: "feature: 戦闘背景を追加",
					inline: false,
				});
			} else {
				expect(body.embeds[0].fields).toHaveLength(2);
				expect(JSON.stringify(body)).not.toContain("戦闘背景を追加");
			}
		});

		it("omits a blank subject without taking text from the body", async () => {
			mockFetch(() => new Response("{}"));
			const event = createMockEvent();
			event.payload.buildTriggerMetadata!.commitMessage = "  \n本文";
			const batch = createMessageBatch("builds-event-subscriptions", [
				createQueueMessage(event),
			]);
			await worker.queue(batch, { DISCORD_WEBHOOK_URL: discord });
			const body = JSON.parse(fetchCalls[0].init?.body as string);
			expect(JSON.stringify(body)).not.toContain("コミットメッセージ");
			expect(JSON.stringify(body)).not.toContain("本文");
		});

		it("keeps long subjects within Discord's field limit without splitting emoji", async () => {
			mockFetch(() => new Response("{}"));
			const event = createMockEvent();
			event.payload.buildTriggerMetadata!.commitMessage = "🌊".repeat(513);
			const batch = createMessageBatch("builds-event-subscriptions", [
				createQueueMessage(event),
			]);
			await worker.queue(batch, { DISCORD_WEBHOOK_URL: discord });
			const body = JSON.parse(fetchCalls[0].init?.body as string);
			expect(body.embeds[0].fields[3].value).toBe("🌊".repeat(511) + "…");
		});

		const gameEnv = {
			DISCORD_WEBHOOK_URL: discord,
			GITHUB_TOKEN: "test-read-only",
			GAME_URL_TEST_WORKER: "https://play.example.org/",
		};

		async function notify(event: CloudflareEvent, settings = gameEnv) {
			const batch = createMessageBatch("builds-event-subscriptions", [
				createQueueMessage(event),
			]);
			const ack = vi.spyOn(batch.messages[0], "ack");
			await worker.queue(batch, settings);
			expect(ack).toHaveBeenCalledOnce();
			const calls = fetchCalls.filter(({ url }) => url.startsWith(discord));
			expect(calls).toHaveLength(1);
			const body = JSON.parse(calls[0].init?.body as string);
			expect(JSON.stringify(body)).not.toContain(gameEnv.GITHUB_TOKEN);
			return body.embeds[0];
		}

		it("links the exact commit and shows its stats, timing, game and logs", async () => {
			const event = createMockEvent();
			event.payload.createdAt = "2025-05-01T14:59:26Z";
			event.payload.stoppedAt = "2025-05-01T15:00:13Z";
			const hash = "abcd".repeat(16);
			event.payload.buildTriggerMetadata!.commitHash = hash;
			mockFetch((url) =>
				url === "https://api.github.com/graphql"
					? Response.json({
							data: {
								repository: {
									object: {
										changedFilesIfAvailable: 9,
										additions: 282,
										deletions: 16,
									},
								},
							},
						})
					: new Response("{}"),
			);
			const embed = await notify(event);
			expect(fetchCalls).toHaveLength(2);
			const init = fetchCalls[0].init!;
			expect(init.redirect).toBe("manual");
			expect(new Headers(init.headers).get("Authorization")).toBe(
				"Bearer test-read-only",
			);
			expect(JSON.parse(init.body as string).variables).toEqual({
				owner: "cloudflare",
				name: "test-worker-repo",
				sha: hash,
			});
			expect(
				embed.fields.map((field: { value: string }) => field.value),
			).toEqual([
				"main",
				"[abcdabc](https://github.com/cloudflare/test-worker-repo/commit/" +
					hash +
					")",
				"47秒",
				"Fix bug in authentication",
				"📁 9ファイル　🟢 +282　🔴 -16",
				"🌐 [ゲームを開く](https://play.example.org/)　｜　📋 [ビルドログ](" +
					embed.url +
					")",
			]);
			expect(embed.footer.text).toBe("2025/05/02 00:00 JST");
		});

		it.each([403, 429, 500, 200, 0])(
			"still delivers success when GitHub is unavailable (%i)",
			async (code) => {
				mockFetch((url) => {
					if (url.startsWith(discord)) return new Response("{}");
					if (!code) throw new Error("network failure");
					return Response.json(
						{ errors: [{ message: "private details" }] },
						{ status: code },
					);
				});
				const event = createMockEvent();
				event.payload.buildTriggerMetadata!.commitHash = "a".repeat(40);
				const embed = await notify(event);
				expect(fetchCalls).toHaveLength(2);
				expect(JSON.stringify(embed)).not.toMatch(/変更内容|private details/);
				expect(JSON.stringify(embed)).toContain("1分18秒");
			},
		);

		it("never links a preview branch or a different Worker to the game", async () => {
			mockFetch(() => new Response("{}"));
			const event = createMockEvent();
			event.payload.buildTriggerMetadata!.branch = "feature";
			event.payload.stoppedAt = "bad-date";
			const preview = await notify(event);
			expect(preview.footer).toBeUndefined();
			expect(JSON.stringify(preview)).not.toMatch(/所要時間|ゲームを開く/);
			fetchCalls = [];
			event.payload.buildTriggerMetadata!.branch = "main";
			event.source.workerName = "another-worker";
			event.payload.stoppedAt = "2025-04-30T00:00:00Z";
			expect(JSON.stringify(await notify(event))).not.toMatch(
				/所要時間|ゲームを開く/,
			);
		});

		it.each([
			"http://example.org",
			"invalid",
			"https://example.org/?secret=value",
			"https://user:pass@example.org/",
		])("omits an unsafe game link (%s)", async (value) => {
			mockFetch(() => new Response("{}"));
			const embed = await notify(createMockEvent(), {
				...gameEnv,
				GAME_URL_TEST_WORKER: value,
			});
			expect(JSON.stringify(embed)).not.toContain("ゲームを開く");
			expect(JSON.stringify(embed)).toContain("ビルドログ");
		});

		it("does not guess a file count when GitHub returns null", async () => {
			mockFetch(() =>
				Response.json({
					data: {
						repository: {
							object: {
								changedFilesIfAvailable: null,
								additions: 5,
								deletions: 0,
							},
						},
					},
				}),
			);
			const event = createMockEvent();
			event.payload.buildTriggerMetadata!.commitHash = "a".repeat(40);
			const embed = await notify(event);
			expect(fetchCalls).toHaveLength(2);
			expect(JSON.stringify(embed)).not.toContain("変更内容");
		});

		it("skips enrichment for failed builds and missing metadata", async () => {
			mockFetch(() => new Response("{}"));
			const event = createMockEvent({
				type: "cf.workersBuilds.worker.build.failed",
			});
			event.payload.buildTriggerMetadata!.commitHash = "b".repeat(40);
			expect((await notify(event)).fields).toHaveLength(2);
			expect(fetchCalls).toHaveLength(1);
			fetchCalls = [];
			event.type = "cf.workersBuilds.worker.build.succeeded";
			delete event.payload.buildTriggerMetadata;
			const embed = await notify(event);
			expect(fetchCalls).toHaveLength(1);
			expect(JSON.stringify(embed)).not.toMatch(/ゲームを開く|コミット/);
			expect(JSON.stringify(embed)).toContain("ビルドログ");
		});

		it("uses the native Discord endpoint for a Slack-compatible URL", async () => {
			mockFetch(() => new Response("{}"));
			const batch = createMessageBatch("builds-event-subscriptions", [
				createQueueMessage(createMockEvent()),
			]);
			await worker.queue(batch, { DISCORD_WEBHOOK_URL: discord + "/slack" });
			expect(fetchCalls[0].url).toBe(discord + "?wait=true");
		});

		it("does not forward the payload to another host", async () => {
			mockFetch(() => new Response("{}"));
			const batch = createMessageBatch("builds-event-subscriptions", [
				createQueueMessage(createMockEvent()),
			]);
			await worker.queue(batch, {
				DISCORD_WEBHOOK_URL: discord.replace(
					"discord.com",
					"discord.com.example.org",
				),
			});
			expect(fetchCalls).toHaveLength(0);
		});

		it.each([307, 429])("retries HTTP %i without ack", async (status) => {
			mockFetch(() => new Response(null, { status }));
			const batch = createMessageBatch("builds-event-subscriptions", [
				createQueueMessage(createMockEvent()),
			]);
			const retry = vi.spyOn(batch.messages[0], "retry");
			const ack = vi.spyOn(batch.messages[0], "ack");
			await worker.queue(batch, { DISCORD_WEBHOOK_URL: discord });
			expect(retry).toHaveBeenCalledOnce();
			expect(ack).not.toHaveBeenCalled();
		});

		it("ignores started events", async () => {
			mockFetch(() => new Response("{}"));
			const batch = createMessageBatch("builds-event-subscriptions", [
				createQueueMessage(
					createMockEvent({ type: "cf.workersBuilds.worker.build.started" }),
				),
			]);
			await worker.queue(batch, { DISCORD_WEBHOOK_URL: discord });
			expect(fetchCalls).toHaveLength(0);
		});
	});

	// =========================================================================
	// SUCCESS EVENTS
	// =========================================================================

	describe("Successful Builds", () => {
		it("should send production deploy notification with live URL", async () => {
			mockFetch((url) => {
				if (url.includes("/builds/builds/") && !url.includes("/logs")) {
					return new Response(JSON.stringify({ result: {} }));
				}
				if (url.includes("/subdomain")) {
					return new Response(
						JSON.stringify({ result: { subdomain: "my-account" } }),
					);
				}
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent({
				type: "cf.workersBuilds.worker.build.succeeded",
				payload: {
					buildUuid: "build-123",
					status: "stopped",
					buildOutcome: "success",
					createdAt: "2025-05-01T02:48:57.132Z",
					buildTriggerMetadata: {
						buildTriggerSource: "push_event",
						branch: "main",
						commitHash: "abc123def456",
						commitMessage: "Deploy to production",
						author: "dev@example.com",
						buildCommand: "npm run build",
						deployCommand: "npm run deploy",
						rootDirectory: "/",
						repoName: "my-worker",
						providerAccountName: "cloudflare",
						providerType: "github",
					},
				},
			});

			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			await worker.queue(batch, env);

			expect(slackPayloads).toHaveLength(1);
			const payload = slackPayloads[0];
			expect(payload.blocks).toBeDefined();
			expect(payload.blocks[0].text.text).toContain("Production Deploy");
			expect(payload.blocks[0].text.text).toContain("test-worker");
		});

		it("should send preview deploy notification for feature branch", async () => {
			mockFetch((url) => {
				if (url.includes("/builds/builds/") && !url.includes("/logs")) {
					return new Response(
						JSON.stringify({
							result: { preview_url: "https://preview-abc123.workers.dev" },
						}),
					);
				}
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent({
				type: "cf.workersBuilds.worker.build.succeeded",
				payload: {
					buildUuid: "build-123",
					status: "stopped",
					buildOutcome: "success",
					createdAt: "2025-05-01T02:48:57.132Z",
					buildTriggerMetadata: {
						buildTriggerSource: "push_event",
						branch: "feature/new-feature",
						commitHash: "def456abc789",
						commitMessage: "Add new feature",
						author: "dev@example.com",
						buildCommand: "npm run build",
						deployCommand: "npm run deploy",
						rootDirectory: "/",
						repoName: "my-worker",
						providerAccountName: "cloudflare",
						providerType: "github",
					},
				},
			});

			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			await worker.queue(batch, env);

			expect(slackPayloads).toHaveLength(1);
			const payload = slackPayloads[0];
			expect(payload.blocks[0].text.text).toContain("Preview Deploy");
		});
	});

	// =========================================================================
	// FAILED BUILDS
	// =========================================================================

	describe("Failed Builds", () => {
		it("should send failure notification with error message", async () => {
			mockFetch((url) => {
				if (url.includes("/logs")) {
					return new Response(
						JSON.stringify({
							result: {
								lines: [
									[1, "Installing dependencies..."],
									[2, "Building worker..."],
									[3, '✘ [ERROR] Could not resolve "missing-module"'],
									[4, "Build failed"],
								],
								truncated: false,
							},
						}),
					);
				}
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent({
				type: "cf.workersBuilds.worker.build.failed",
				payload: {
					buildUuid: "build-failed-123",
					status: "stopped",
					buildOutcome: "failure",
					createdAt: "2025-05-01T02:48:57.132Z",
					stoppedAt: "2025-05-01T02:49:30.132Z",
					buildTriggerMetadata: {
						buildTriggerSource: "push_event",
						branch: "feature/broken",
						commitHash: "broken123",
						commitMessage: "This will fail",
						author: "dev@example.com",
						buildCommand: "npm run build",
						deployCommand: "npm run deploy",
						rootDirectory: "/",
						repoName: "my-worker",
						providerAccountName: "cloudflare",
						providerType: "github",
					},
				},
			});

			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			await worker.queue(batch, env);

			expect(slackPayloads).toHaveLength(1);
			const payload = slackPayloads[0];
			expect(payload.blocks[0].text.text).toContain("Build Failed");

			// Should have error in code block
			const errorBlock = payload.blocks.find((b: any) =>
				b.text?.text?.includes("```"),
			);
			expect(errorBlock).toBeDefined();
			expect(errorBlock.text.text).toContain("ERROR");
		});

		it("should extract first error from logs, not last", async () => {
			mockFetch((url) => {
				if (url.includes("/logs")) {
					return new Response(
						JSON.stringify({
							result: {
								lines: [
									[1, "Starting build..."],
									[2, "✘ [ERROR] First error - this is the root cause"],
									[3, "✘ [ERROR] Second error - cascading failure"],
									[4, "✘ [ERROR] Third error - another cascade"],
								],
								truncated: false,
							},
						}),
					);
				}
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent({
				type: "cf.workersBuilds.worker.build.failed",
				payload: {
					buildUuid: "build-123",
					status: "stopped",
					buildOutcome: "failure",
					createdAt: "2025-05-01T02:48:57.132Z",
				},
			});

			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			await worker.queue(batch, env);

			const errorBlock = slackPayloads[0].blocks.find((b: any) =>
				b.text?.text?.includes("```"),
			);
			expect(errorBlock.text.text).toContain("First error");
		});

		it("should include View Logs button with dashboard URL", async () => {
			mockFetch((url) => {
				if (url.includes("/logs")) {
					return new Response(
						JSON.stringify({
							result: { lines: [[1, "Error: Build failed"]], truncated: false },
						}),
					);
				}
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent({
				type: "cf.workersBuilds.worker.build.failed",
				payload: {
					buildUuid: "build-uuid-123",
					status: "stopped",
					buildOutcome: "failure",
					createdAt: "2025-05-01T02:48:57.132Z",
				},
				metadata: {
					accountId: "account-xyz",
					eventSubscriptionId: "sub-123",
					eventSchemaVersion: 1,
					eventTimestamp: "2025-05-01T02:48:57.132Z",
				},
			});

			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			await worker.queue(batch, env);

			const payload = slackPayloads[0];
			expect(payload.blocks[0].accessory).toBeDefined();
			expect(payload.blocks[0].accessory.text.text).toBe("View Logs");
			expect(payload.blocks[0].accessory.url).toContain("dash.cloudflare.com");
			expect(payload.blocks[0].accessory.url).toContain("account-xyz");
		});
	});

	// =========================================================================
	// CANCELLED BUILDS
	// =========================================================================

	describe("Cancelled Builds", () => {
		it("should send cancellation notification (cancelled spelling)", async () => {
			mockFetch((url) => {
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent({
				type: "cf.workersBuilds.worker.build.failed",
				payload: {
					buildUuid: "build-cancelled-123",
					status: "stopped",
					buildOutcome: "cancelled",
					createdAt: "2025-05-01T02:48:57.132Z",
				},
			});

			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			await worker.queue(batch, env);

			expect(slackPayloads).toHaveLength(1);
			expect(slackPayloads[0].blocks[0].text.text).toContain("Build Cancelled");
		});

		it("should not fetch logs for cancelled builds", async () => {
			mockFetch((url) => {
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent({
				type: "cf.workersBuilds.worker.build.failed",
				payload: {
					buildUuid: "build-123",
					status: "stopped",
					buildOutcome: "cancelled",
					createdAt: "2025-05-01T02:48:57.132Z",
				},
			});

			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			await worker.queue(batch, env);

			const logsCall = fetchCalls.find((call) => call.url.includes("/logs"));
			expect(logsCall).toBeUndefined();
		});
	});

	// =========================================================================
	// ERROR HANDLING
	// =========================================================================

	describe("Error Handling", () => {
		it("should handle missing SLACK_WEBHOOK_URL gracefully", async () => {
			const event = createMockEvent();
			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			const envWithoutSlack = { ...env, SLACK_WEBHOOK_URL: "" };

			// Should not throw
			await worker.queue(batch, envWithoutSlack as typeof env);
		});

		it("should handle API errors gracefully and still send notification", async () => {
			mockFetch((url) => {
				if (url.includes("api.cloudflare.com")) {
					throw new Error("Network error");
				}
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent();
			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			// Should not throw and should still send notification
			await worker.queue(batch, env);
			expect(slackPayloads).toHaveLength(1);
		});
	});

	// =========================================================================
	// BATCH PROCESSING
	// =========================================================================

	describe("Batch Processing", () => {
		it("should process multiple messages and skip started/queued events", async () => {
			mockFetch((url) => {
				if (url.includes("/builds/builds/") && !url.includes("/logs")) {
					return new Response(JSON.stringify({ result: {} }));
				}
				if (url.includes("/subdomain")) {
					return new Response(
						JSON.stringify({ result: { subdomain: "test" } }),
					);
				}
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const events = [
				createMockEvent({
					type: "cf.workersBuilds.worker.build.started",
					payload: {
						buildUuid: "build-1",
						status: "running",
						buildOutcome: null,
						createdAt: "2025-05-01T02:48:57.132Z",
					},
				}),
				createMockEvent({ type: "cf.workersBuilds.worker.build.succeeded" }),
			];

			const messages = events.map(createQueueMessage);
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			await worker.queue(batch, env);

			// Only the succeeded event should trigger a notification
			expect(slackPayloads).toHaveLength(1);
			expect(slackPayloads[0].blocks[0].text.text).toContain(
				"Production Deploy",
			);
		});
	});

	// =========================================================================
	// METADATA HANDLING
	// =========================================================================

	describe("Metadata Handling", () => {
		it("should handle missing buildTriggerMetadata gracefully", async () => {
			mockFetch((url) => {
				if (url.includes("/builds/builds/") && !url.includes("/logs")) {
					return new Response(JSON.stringify({ result: {} }));
				}
				if (url.includes("/subdomain")) {
					return new Response(
						JSON.stringify({ result: { subdomain: "test" } }),
					);
				}
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent({
				payload: {
					buildUuid: "build-123",
					status: "stopped",
					buildOutcome: "success",
					createdAt: "2025-05-01T02:48:57.132Z",
					buildTriggerMetadata: undefined,
				},
			});

			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			// Should not throw
			await worker.queue(batch, env);
			expect(slackPayloads).toHaveLength(1);
		});
	});

	// =========================================================================
	// FALLBACK HANDLING
	// =========================================================================

	describe("Fallback Handling", () => {
		it("should send notification without URLs when CLOUDFLARE_API_TOKEN is missing", async () => {
			mockFetch((url) => {
				if (url.includes("hooks.slack.com")) {
					return new Response("ok");
				}
				if (url.includes("api.cloudflare.com")) {
					throw new Error("Should not call Cloudflare API without token");
				}
				return new Response("Not found", { status: 404 });
			});

			const event = createMockEvent();
			const messages = [createQueueMessage(event)];
			const batch = createMessageBatch("builds-event-subscriptions", messages);

			const envWithoutToken = { ...env, CLOUDFLARE_API_TOKEN: "" };
			await worker.queue(batch, envWithoutToken as typeof env);

			// Should still send notification without API token
			expect(slackPayloads).toHaveLength(1);
			expect(slackPayloads[0].blocks[0].text.text).toContain(
				"Production Deploy",
			);
		});
	});
});
