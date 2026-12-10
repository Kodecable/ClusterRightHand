import type { LogKind, ServerLogLine, ServerLogsResponse } from "@crh/api";
import { useQuery } from "@tanstack/react-query";
import { useRef } from "react";
import { http, queryString } from "@/lib/api/client";

const MAX_CLIENT_LINES = 1024;

export const logKeys = {
	all: ["logs"] as const,
	kind: (kind: LogKind) => ["logs", kind] as const,
};

export function useServerLogs(kind: LogKind) {
	const buffersRef = useRef<Record<LogKind, ServerLogLine[]>>({ app: [], access: [] });

	return useQuery({
		queryKey: logKeys.kind(kind),
		queryFn: async ({ signal }) => {
			const prev = buffersRef.current[kind];
			const after = prev.at(-1)?.seq;
			const res = await http.get<ServerLogsResponse>(`/logs${queryString({ kind, after })}`, { signal });
			const next = res.reset ? res.lines.slice(-MAX_CLIENT_LINES) : [...prev, ...res.lines].slice(-MAX_CLIENT_LINES);
			buffersRef.current[kind] = next;
			return next;
		},
		refetchInterval: 5_000,
	});
}
