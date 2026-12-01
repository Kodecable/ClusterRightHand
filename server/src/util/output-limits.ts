/**
 * The hard bound on one tool result (doc/design/agent-runtime.md "Tool output"): the harness cuts every result
 * of every tool to it, so no tool can return more, whatever it builds. A tool that pages its own output keeps a
 * smaller page of its own (see {@link OUTPUT_PAGE_BYTES}); pty output has its own byte caps for the same reason.
 */
export const MAX_RESULT_BYTES = 128 * 1024;
export const MAX_RESULT_LINES = 2_560;

/**
 * The page a tool that pages its own output keeps, before the harness bound: an extension's result, an API
 * response, a documentation page. Each of those tools may choose its own page; this is the one they share.
 */
export const OUTPUT_PAGE_BYTES = 50 * 1024;
export const OUTPUT_PAGE_LINES = 2_000;
