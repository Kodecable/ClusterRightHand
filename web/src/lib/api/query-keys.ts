/**
 * Cross-feature TanStack Query keys and cache invalidation helpers.
 *
 * Kept in `lib/api` so feature API modules can invalidate related caches without
 * importing each other's hooks or creating bidirectional feature dependencies.
 */
import type { ApprovalRequest, CursorQuery, TaskGroupView, TaskView } from "@crh/api";
import type { QueryClient } from "@tanstack/react-query";

export const approvalKeys = {
	all: ["approvals"] as const,
	list: () => ["approvals", "list"] as const,
};

export interface TaskFilters extends CursorQuery {
	state?: string;
	source?: "session" | "user" | "api_token";
	nodeId?: string;
	/** Tasks whose acting user (`onBehalfOfUserId`) is this user. */
	userId?: string;
	/** Include tasks with a purpose, such as the node file manager's browse tasks. */
	includePurpose?: boolean;
}

export const taskKeys = {
	all: ["tasks"] as const,
	list: () => ["tasks", "list"] as const,
	listPage: (filters: TaskFilters) =>
		[
			"tasks",
			"list",
			{
				state: filters.state ?? "",
				source: filters.source ?? "",
				nodeId: filters.nodeId ?? "",
				userId: filters.userId ?? "",
				includePurpose: filters.includePurpose === true ? "1" : "",
			},
		] as const,
	detail: (id: string) => ["tasks", "detail", id] as const,
	taskGroup: (id: string) => ["tasks", "task-group", id] as const,
	taskGroupAuthorization: (id: string) => ["tasks", "task-group-authorization", id] as const,
};

/**
 * A task detail response also carries the compact approval request while the task waits (the server builds
 * it). It rides on the view object so every existing `TaskView` consumer keeps its type; the approval panel
 * reads `request` and ignores the extra field elsewhere.
 */
export type TaskDetailView = TaskView & { request?: ApprovalRequest | null };
/** The same for a task group. */
export type TaskGroupDetailView = TaskGroupView & { request?: ApprovalRequest | null };

export const nodeGroupKeys = {
	all: ["node-groups"] as const,
	list: () => ["node-groups", "list"] as const,
};

/**
 * Refreshes what a decision, a signature or a cancel changes: the approvals
 * list behind the sidebar badge and the Approvals page (it carries the pending
 * signatures too) and the tasks and task groups those decisions show.
 */
export function invalidatePendingDecisions(queryClient: QueryClient): void {
	void queryClient.invalidateQueries({ queryKey: approvalKeys.all });
	void queryClient.invalidateQueries({ queryKey: taskKeys.all });
}
