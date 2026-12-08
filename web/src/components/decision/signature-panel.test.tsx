import type {
	ApprovalRequest,
	AuthorizationPhase,
	PendingAuthorization,
	PendingPasskey,
	PendingSignOption,
} from "@crh/api";
import { startAuthentication } from "@simplewebauthn/browser";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { grantCommand, reusableGrantCommand, sshKeygenRecipe } from "@/lib/authorization";
import { copyText } from "@/lib/clipboard";
import { renderWithI18n, renderWithRouter } from "@/test/render";
import { SignaturePanel, type SubmitSignature } from "./signature-panel";

vi.mock("@simplewebauthn/browser", () => ({
	startAuthentication: vi.fn(async () => ({ id: "credential-1", response: { clientDataJSON: "x" } })),
}));

vi.mock("@/lib/clipboard", () => ({ copyText: vi.fn(async () => true) }));

const trust = vi.hoisted(() => ({
	window: null as
		| null
		| { kind: "open"; openedAtMs: number; openedByUid: number; untilMs: number }
		| { kind: "closed" },
}));

const PAYLOAD = "o2dub2RlcwFhZ3JvdXA6d2Vi";
const SPEC = "oWNraW5kZGV4ZWNhYXJndgaDZ2FyZ3ZjeXN0ZW1jdGw=";
const OPERATION = "systemctl restart nginx";

const signPayload = (overrides: Partial<PendingSignOption["payload"]> = {}): PendingSignOption["payload"] => ({
	id: "a".repeat(64),
	payload: PAYLOAD,
	spec: SPEC,
	challenge: "challenge-b64url",
	deadline: "2026-10-31T12:00:00.000Z",
	taskIds: ["task-1"],
	attempt: 2,
	passkeys: [],
	decoded: {
		nodes: ["node-1"],
		command: { match: "spec", specSha256: "b".repeat(64) },
		issuedAt: "2026-10-30T12:00:00.000Z",
		deadline: "2026-10-31T12:00:00.000Z",
		taskIds: ["task-1"],
		attempt: 2,
		note: "",
	},
	...overrides,
});

const signOption = (overrides: Partial<PendingSignOption> = {}): PendingSignOption => ({
	kind: "sign",
	entries: [{ name: "alice", role: "user", credential: "sshsig" }],
	ttlMs: 86_400_000,
	reusableScope: null,
	payload: signPayload(),
	...overrides,
});

const pending = (overrides: Partial<PendingAuthorization> = {}): PendingAuthorization => ({
	options: [signOption()],
	lastRejection: null,
	...overrides,
});

const request = (overrides: Partial<ApprovalRequest> = {}): ApprovalRequest => ({
	kind: "task",
	id: "task-1",
	phase: "awaiting_signature",
	source: { type: "session", sessionId: "root-1", title: "Clean up" },
	action: { type: "exec", command: OPERATION },
	nodes: ["worker-01"],
	privileged: true,
	alwaysAllow: [],
	...overrides,
});

const passkey = (overrides: Partial<PendingPasskey> = {}): PendingPasskey => ({
	credentialId: "Y3JlZA",
	name: "YubiKey",
	rpId: "crh.example.com",
	origins: ["https://crh.example.com"],
	requireUv: true,
	entry: "yubikey",
	...overrides,
});

/** A panel whose pending authorization changes on a click, as a sync pass would change it. */
function Synced({ first, second }: { first: PendingAuthorization; second: PendingAuthorization }) {
	const [current, setCurrent] = useState(first);
	return (
		<>
			<button type="button" onClick={() => setCurrent(second)}>
				sync
			</button>
			<SignaturePanel
				request={request()}
				phase="waiting"
				pending={current}
				onSubmit={async () => {}}
				onReject={() => {}}
			/>
		</>
	);
}

function renderPanel(overrides: {
	phase?: AuthorizationPhase;
	pending?: PendingAuthorization;
	request?: ApprovalRequest;
	onSubmit?: (input: SubmitSignature) => Promise<unknown>;
	onChanged?: () => void;
	onReject?: (reason: string) => void;
	variant?: "inline" | "page";
}) {
	return renderWithRouter(
		<SignaturePanel
			request={overrides.request ?? request()}
			variant={overrides.variant}
			phase={overrides.phase ?? "waiting"}
			pending={overrides.pending ?? pending()}
			onSubmit={overrides.onSubmit ?? (async () => {})}
			onChanged={overrides.onChanged}
			onReject={overrides.onReject ?? (() => {})}
		/>,
	);
}

beforeEach(() => {
	trust.window = { kind: "closed" };
	vi.stubGlobal(
		"fetch",
		vi.fn(
			async () =>
				new Response(JSON.stringify({ trust: { summary: { localWindow: trust.window } } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		),
	);
});

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("SignaturePanel", () => {
	test("renders the compact ApprovalRequest as its summary and defaults to crhu", async () => {
		await renderPanel({});
		const card = screen.getByRole("region", { name: "Your signature is needed" });
		expect(within(card).getByTestId("decision-detail")).toHaveTextContent(OPERATION);
		expect(within(card).getByTestId("decision-meta")).toHaveTextContent("Nodes: worker-01");
		expect(within(card).getByText("Privileged")).toBeInTheDocument();
		expect(screen.getByRole("tab", { selected: true })).toHaveTextContent(/^crhu$/);
		expect(screen.queryByRole("tab", { name: "Passkey" })).not.toBeInTheDocument();
		// An inline signature wait never shows the source.
		expect(screen.queryByText(/Source:/)).not.toBeInTheDocument();
	});

	test("the page variant links the requesting session", async () => {
		await renderPanel({ variant: "page" });
		expect(screen.getByRole("link", { name: "Clean up" })).toHaveAttribute("href", "/sessions/root-1");
	});

	test("the copy button copies the full crhu sign command", async () => {
		await renderPanel({});
		fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
		await waitFor(() => expect(vi.mocked(copyText)).toHaveBeenCalledWith(grantCommand(PAYLOAD, SPEC)));
		// The visible line truncates; the full command stays in the title.
		expect(screen.getByTestId("decision-command")).toHaveAttribute("title", grantCommand(PAYLOAD, SPEC));
	});

	test("the copied command carries the matching credential fingerprints as hints", async () => {
		const fingerprints = ["SHA256:one", "SHA256:two"];
		await renderPanel({ pending: pending({ options: [signOption({ fingerprints })] }) });
		const command = grantCommand(PAYLOAD, SPEC, fingerprints);
		fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
		await waitFor(() => expect(vi.mocked(copyText)).toHaveBeenCalledWith(command));
		expect(screen.getByTestId("decision-command")).toHaveAttribute("title", command);
	});

	test("the crhu tab offers no spec to bind with crhu grant", async () => {
		await renderPanel({});
		expect(screen.queryByRole("button", { name: "Copy spec" })).not.toBeInTheDocument();
		expect(screen.queryByText(/crhu grant/)).not.toBeInTheDocument();
	});

	test("the OpenSSH tab copies the full manual recipe", async () => {
		await renderPanel({});
		fireEvent.click(screen.getByRole("tab", { name: "OpenSSH" }));
		// The old panel stays mounted for its exit transition; wait until only the new one is visible.
		await waitFor(() => expect(screen.getAllByRole("button", { name: "Copy command" })).toHaveLength(1));
		fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
		await waitFor(() => expect(vi.mocked(copyText)).toHaveBeenCalledWith(sshKeygenRecipe(PAYLOAD)));
	});

	test("a trusted Passkey is the default tab, one button per credential", async () => {
		const onSubmit = vi.fn(async (_input: SubmitSignature) => {});
		await renderPanel({
			pending: pending({
				options: [
					signOption({
						payload: signPayload({
							passkeys: [passkey(), passkey({ credentialId: "b3RoZXI", name: "Backup", rpId: "other.example.com" })],
						}),
					}),
				],
			}),
			onSubmit,
		});
		await waitFor(() => expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Passkey"));
		const yubikeyButton = screen.getByRole("button", { name: "Sign with “YubiKey”" });
		expect(yubikeyButton).toHaveAttribute("title", "Sign with “YubiKey”");
		expect(yubikeyButton).toHaveClass("max-w-full");
		fireEvent.click(yubikeyButton);
		await waitFor(() => expect(startAuthentication).toHaveBeenCalled());
		expect(startAuthentication).toHaveBeenCalledWith({
			optionsJSON: expect.objectContaining({
				rpId: "crh.example.com",
				challenge: "challenge-b64url",
				userVerification: "required",
			}),
		});
		await waitFor(() =>
			expect(onSubmit).toHaveBeenCalledWith({
				payload: PAYLOAD,
				webauthn: { id: "credential-1", response: { clientDataJSON: "x" } },
			}),
		);
		// The second credential keeps its own RP: task groups can mix RPs.
		expect(screen.getByRole("button", { name: "Sign with “Backup”" })).toBeInTheDocument();
	});

	test("a task the owner already signed says it waits for its node", async () => {
		renderPanel({ pending: pending({ options: [{ kind: "awaiting_node" }] }) });
		expect(await screen.findByText("Signed. The task is sent when its node is back online.")).toBeInTheDocument();
		expect(screen.getByRole("tab", { name: "Reject" })).toBeInTheDocument();
	});

	test("the pasted authorization is submitted from the crhu sign tab", async () => {
		const onSubmit = vi.fn(async (_input: SubmitSignature) => {});
		await renderPanel({ onSubmit });
		fireEvent.change(screen.getByLabelText("Signature"), {
			target: { value: "  signed-payload  " },
		});
		fireEvent.click(screen.getByRole("button", { name: "Submit authorization" }));
		await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ authorization: "signed-payload" }));
		expect(await screen.findByRole("status")).toHaveTextContent("Authorization submitted.");
	});

	test("a preparing wait shows Preparing with Reject and no tabs", async () => {
		const onReject = vi.fn<(reason: string) => void>();
		await renderWithRouter(
			<SignaturePanel request={request()} phase="preparing" onSubmit={async () => {}} onReject={onReject} />,
		);
		expect(screen.getByText("Preparing the payload to sign…")).toBeInTheDocument();
		expect(screen.getByTestId("decision-reject")).toBeInTheDocument();
		fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "  not signing  " } });
		fireEvent.click(screen.getByRole("button", { name: "Reject" }));
		expect(onReject).toHaveBeenCalledWith("not signing");
		expect(screen.queryAllByRole("tab")).toHaveLength(0);
	});

	test("an ended wait shows one neutral line, no controls, and refreshes the page once", async () => {
		const onChanged = vi.fn<() => void>();
		const ended = (phase: AuthorizationPhase) => (
			<SignaturePanel
				request={request()}
				phase={phase}
				onSubmit={async () => {}}
				onChanged={onChanged}
				onReject={() => {}}
			/>
		);
		const view = renderWithI18n(ended("preparing"));
		expect(screen.getByText("Preparing the payload to sign…")).toBeInTheDocument();
		expect(onChanged).not.toHaveBeenCalled();

		// The server's next poll says the wait is over (signed, rejected, cancelled, expired, another tab).
		view.rerender(ended("ended"));
		await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
		expect(screen.getByText("No longer waiting for a signature.")).toBeInTheDocument();
		expect(screen.queryByText("Preparing the payload to sign…")).not.toBeInTheDocument();
		expect(screen.queryByTestId("decision-reject")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Reject" })).not.toBeInTheDocument();
		expect(screen.queryByLabelText("Reason (optional)")).not.toBeInTheDocument();
		expect(screen.queryAllByRole("tab")).toHaveLength(0);

		// Rerenders and later polls reporting the same ended phase must not ask the page to refresh again.
		view.rerender(ended("ended"));
		view.rerender(ended("ended"));
		expect(onChanged).toHaveBeenCalledTimes(1);
	});

	test("a wait that ends again after a retry notifies the page again", async () => {
		const onChanged = vi.fn<() => void>();
		const panel = (phase: AuthorizationPhase) => (
			<SignaturePanel
				request={request()}
				phase={phase}
				pending={phase === "waiting" ? pending() : undefined}
				onSubmit={async () => {}}
				onChanged={onChanged}
				onReject={() => {}}
			/>
		);
		const view = renderWithI18n(panel("ended"));
		await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));

		// A retryable crha rejection sends the task back to awaiting_authorization with the panel still mounted.
		view.rerender(panel("waiting"));
		expect(screen.getByRole("tab", { name: "Reject" })).toBeInTheDocument();

		// Ending a second time must refresh the page again, or the panel would sit on the neutral line.
		view.rerender(panel("ended"));
		await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2));
		expect(screen.getByText("No longer waiting for a signature.")).toBeInTheDocument();

		// Later polls reporting the same ended phase still notify once.
		view.rerender(panel("ended"));
		expect(onChanged).toHaveBeenCalledTimes(2);
	});

	test("a waiting wait shows the planned tabs", async () => {
		await renderPanel({});
		expect(screen.getByRole("tab", { name: "Reject" })).toBeInTheDocument();
		expect(screen.getByRole("tab", { name: "crhu" })).toBeInTheDocument();
		expect(screen.queryByText("Preparing the payload to sign…")).not.toBeInTheDocument();
		expect(screen.queryByText("No longer waiting for a signature.")).not.toBeInTheDocument();
	});

	test("no Local tab is offered when the plan has only a sign option", async () => {
		await renderPanel({});
		expect(screen.queryByRole("tab", { name: "Local" })).not.toBeInTheDocument();
	});

	test("the Local tab shows the command and the node", async () => {
		await renderPanel({
			pending: pending({
				options: [signOption(), { kind: "local_window", nodeId: "node-1", nodeName: "worker-01" }],
			}),
		});
		trust.window = { kind: "closed" };
		fireEvent.click(screen.getByRole("tab", { name: "Local" }));
		await waitFor(() => expect(screen.getAllByRole("button", { name: "Copy command" })).toHaveLength(1));
		expect(screen.getByText("sudo crha approve --for 30m")).toBeInTheDocument();
		expect(screen.getByText(/Run this on worker-01/)).toBeInTheDocument();
	});

	test("the Local tab reports a window that is already open", async () => {
		trust.window = {
			kind: "open",
			openedAtMs: Date.now() - 60_000,
			openedByUid: 1000,
			untilMs: Date.parse("2026-10-31T12:00:00.000Z"),
		};
		await renderPanel({
			pending: pending({ options: [{ kind: "local_window", nodeId: "node-1", nodeName: "worker-01" }] }),
		});
		fireEvent.click(screen.getByRole("tab", { name: "Local" }));
		expect(await screen.findByText(/A local approval window is open on worker-01/)).toBeInTheDocument();
		// The command stays visible, so the owner can still open a fresh window.
		expect(screen.getByText("sudo crha approve --for 30m")).toBeInTheDocument();
	});

	test("a task group's signature request names its nodes, not the stored UUIDs", async () => {
		await renderPanel({
			request: request({
				kind: "task_group",
				id: "group-1",
				nodes: ["worker-01", "worker-02"],
			}),
		});
		expect(screen.getByTestId("decision-meta")).toHaveTextContent("Nodes: worker-01, worker-02");
		expect(screen.queryByText(/node-2/)).not.toBeInTheDocument();
	});

	test("when the selected tab disappears in a sync it falls back to the tab after Reject", async () => {
		const withWindow = pending({
			options: [signOption(), { kind: "local_window", nodeId: "node-1", nodeName: "worker-01" }],
		});
		await renderWithRouter(<Synced first={withWindow} second={pending({ options: [signOption()] })} />);
		fireEvent.click(screen.getByRole("tab", { name: "Local" }));
		expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("Local");
		fireEvent.click(screen.getByRole("button", { name: "sync" }));
		expect(screen.queryByRole("tab", { name: "Local" })).not.toBeInTheDocument();
		expect(screen.getByRole("tab", { selected: true })).toHaveTextContent("crhu");
	});

	test("without a reusable scope no 5-minute tab is offered", async () => {
		await renderPanel({
			pending: pending({ options: [signOption({ payload: signPayload({ passkeys: [passkey()] }) })] }),
		});
		expect(screen.queryByRole("tab", { name: "Passkey 5min" })).not.toBeInTheDocument();
		expect(screen.queryByRole("tab", { name: "crhu 5min" })).not.toBeInTheDocument();
	});

	test("a reusable scope adds a 5-minute twin beside the Passkey and crhu tabs", async () => {
		const scope = { nodes: ["0192f000-0000-7000-8000-000000000001"], method: "exec" as const };
		await renderPanel({
			pending: pending({
				options: [
					signOption({
						reusableScope: scope,
						fingerprints: ["SHA256:one"],
						payload: signPayload({ passkeys: [passkey()] }),
					}),
					{ kind: "local_window", nodeId: "node-1", nodeName: "worker-01" },
				],
			}),
		});
		// Reject always comes first; the panel opens on the tab after it.
		expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
			"Reject",
			"Passkey",
			"Passkey 5min",
			"crhu",
			"crhu 5min",
			"OpenSSH",
			"Local",
		]);
		expect(screen.getByRole("tab", { name: "Passkey" })).toHaveAttribute("aria-selected", "true");
		fireEvent.click(screen.getByRole("tab", { name: "crhu 5min" }));
		const command = reusableGrantCommand({
			nodes: scope.nodes,
			command: { method: "exec", prefix: "" },
			deadline: "5m",
			fingerprints: ["SHA256:one"],
		});
		await waitFor(() => expect(screen.getByTestId("decision-command")).toHaveAttribute("title", command));
		expect(command).toBe(
			"crhu grant --nodes 0192f000-0000-7000-8000-000000000001 --method exec --prefix '' --deadline 5m --hint SHA256:one",
		);
		expect(
			screen.getByText(/every exec task of yours on worker-01 runs without asking for a signature/),
		).toBeInTheDocument();
	});

	test("Passkey 5min drafts the reusable payload, signs its challenge and submits those bytes", async () => {
		const scope = { nodes: ["0192f000-0000-7000-8000-000000000001"], method: "exec" as const };
		const draftBodies: unknown[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input).endsWith("/api/authorizations/draft")) {
					draftBodies.push(JSON.parse(String(init?.body)));
					return new Response(
						JSON.stringify({
							draft: { payload: "short-payload", id: "c".repeat(64), challenge: "short-challenge", decoded: {} },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ trust: { summary: { localWindow: { kind: "closed" } } } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		const onSubmit = vi.fn(async (_input: SubmitSignature) => {});
		await renderPanel({
			pending: pending({
				options: [signOption({ reusableScope: scope, payload: signPayload({ passkeys: [passkey()] }) })],
			}),
			onSubmit,
		});
		fireEvent.click(screen.getByRole("tab", { name: "Passkey 5min" }));
		fireEvent.click(await screen.findByRole("button", { name: "Sign with “YubiKey”" }));
		await waitFor(() =>
			expect(onSubmit).toHaveBeenCalledWith({
				payload: "short-payload",
				webauthn: { id: "credential-1", response: { clientDataJSON: "x" } },
			}),
		);
		expect(draftBodies).toEqual([{ nodes: scope.nodes, command: { method: "exec", prefix: "" }, ttlSeconds: 300 }]);
		expect(startAuthentication).toHaveBeenLastCalledWith({
			optionsJSON: expect.objectContaining({ rpId: "crh.example.com", challenge: "short-challenge" }),
		});
		expect(await screen.findByRole("status")).toHaveTextContent('Signed with Passkey "YubiKey" for 5 minutes.');
	});

	test("Passkey 5min shows a 30 minutes button only for Passkeys whose maxTtlMs allows 30 minutes", async () => {
		const scope = { nodes: ["0192f000-0000-7000-8000-000000000001"], method: "exec" as const };
		const draftBodies: unknown[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				if (String(input).endsWith("/api/authorizations/draft")) {
					draftBodies.push(JSON.parse(String(init?.body)));
					return new Response(
						JSON.stringify({
							draft: { payload: "long-payload", id: "d".repeat(64), challenge: "long-challenge", decoded: {} },
						}),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response(JSON.stringify({ trust: { summary: { localWindow: { kind: "closed" } } } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}),
		);
		const onSubmit = vi.fn(async (_input: SubmitSignature) => {});
		await renderPanel({
			pending: pending({
				options: [
					signOption({
						reusableScope: scope,
						payload: signPayload({
							passkeys: [
								passkey({ name: "Unlimited", maxTtlMs: null }),
								passkey({
									credentialId: "c2hvcnQ",
									name: "ShortOnly",
									rpId: "short.example.com",
									maxTtlMs: 10 * 60 * 1000,
								}),
							],
						}),
					}),
				],
			}),
			onSubmit,
		});
		fireEvent.click(screen.getByRole("tab", { name: "Passkey 5min" }));
		const thirtyMinButtons = await screen.findAllByRole("button", { name: "30 minutes" });
		expect(thirtyMinButtons).toHaveLength(1);
		const thirtyMinButton = thirtyMinButtons[0];
		if (thirtyMinButton === undefined) throw new Error("expected 30 minutes button");
		expect(thirtyMinButton).toHaveAttribute("title", "Sign with “Unlimited” for 30 minutes");
		const panel = screen.getByRole("tabpanel");
		const unlimitedButton = within(panel).getByRole("button", { name: "Sign with “Unlimited”" });
		// 30 minutes sits to the left of the primary 5-minute button for the same Passkey.
		expect(thirtyMinButton.compareDocumentPosition(unlimitedButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(within(panel).getByRole("button", { name: "Sign with “ShortOnly”" })).toBeInTheDocument();

		fireEvent.click(thirtyMinButton);
		await waitFor(() =>
			expect(onSubmit).toHaveBeenCalledWith({
				payload: "long-payload",
				webauthn: { id: "credential-1", response: { clientDataJSON: "x" } },
			}),
		);
		expect(draftBodies).toEqual([{ nodes: scope.nodes, command: { method: "exec", prefix: "" }, ttlSeconds: 1800 }]);
		expect(await screen.findByRole("status")).toHaveTextContent('Signed with Passkey "Unlimited" for 30 minutes.');
	});

	test("Reject sends the trimmed reason to the shared reject tab", async () => {
		const onReject = vi.fn<(reason: string) => void>();
		await renderPanel({ onReject });
		fireEvent.click(screen.getByRole("tab", { name: "Reject" }));
		fireEvent.change(screen.getByLabelText("Reason (optional)"), { target: { value: "  not signing  " } });
		fireEvent.click(screen.getByRole("button", { name: "Reject" }));
		expect(onReject).toHaveBeenCalledWith("not signing");
	});

	test("before the query has data it shows Preparing without Reject", async () => {
		await renderWithRouter(<SignaturePanel request={request()} onSubmit={async () => {}} onReject={() => {}} />);
		expect(screen.getByText("Preparing the payload to sign…")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Reject" })).not.toBeInTheDocument();
		expect(screen.queryByTestId("decision-reject")).not.toBeInTheDocument();
		expect(screen.queryAllByRole("tab")).toHaveLength(0);
	});
});
