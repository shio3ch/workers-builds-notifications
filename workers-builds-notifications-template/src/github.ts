import type { BuildTriggerMetadata } from "./types";

interface CommitStats {
	changedFilesIfAvailable: number | null;
	additions: number;
	deletions: number;
}

interface CommitResponse {
	data?: { repository?: { object?: CommitStats | null } | null };
}

// Ask for aggregate counts only. The REST files array is paginated and includes patches.
const query = `query($owner: String!, $name: String!, $sha: GitObjectID!) {
	repository(owner: $owner, name: $name) {
		object(oid: $sha) {
			... on Commit { changedFilesIfAvailable additions deletions }
		}
	}
}`;

export async function fetchCommitStats(
	meta?: BuildTriggerMetadata,
	token?: string,
): Promise<CommitStats | null> {
	if (
		!token ||
		meta?.providerType?.toLowerCase() !== "github" ||
		!meta.providerAccountName ||
		!meta.repoName ||
		!/^([a-f0-9]{40}|[a-f0-9]{64})$/i.test(meta.commitHash)
	)
		return null;

	try {
		const response = await fetch("https://api.github.com/graphql", {
			method: "POST",
			redirect: "manual",
			signal: AbortSignal.timeout(3000),
			headers: {
				Authorization: `Bearer ${token}`,
				"User-Agent": "workers-builds-notifications",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				query,
				variables: {
					owner: meta.providerAccountName,
					name: meta.repoName,
					sha: meta.commitHash,
				},
			}),
		});
		if (!response.ok) return null;
		const result: CommitResponse = await response.json();
		const stats = result.data?.repository?.object;
		if (
			stats &&
			[stats.changedFilesIfAvailable, stats.additions, stats.deletions].every(
				(count) => count !== null && Number.isSafeInteger(count) && count >= 0,
			)
		) {
			return stats;
		}
	} catch {
		// A missing or slow GitHub response must not delay retries or expose private data.
	}
	return null;
}
