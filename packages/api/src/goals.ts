export type GoalState = "working" | "blocked" | "complete";

export interface SessionGoal {
	id: string;
	objective: string;
	revision: number;
	state: GoalState;
	reason: string | null;
	reasonCode: "user_paused" | "reported" | "round_limit" | "quota" | "run_failed" | null;
	rounds: number;
	roundLimit: number;
	/** Whether the current server process may start the next automatic round. */
	armed: boolean;
}

export type SessionGoalCommand =
	| { action: "set"; objective: string; requestId: string }
	| { action: "pause"; goalId?: string };
