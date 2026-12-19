import type { SigningKey, SystemSettings } from "@crh/api";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vitest";
import { renderWithRouter } from "@/test/render";
import { SystemSettingsPage } from "./pages";

const REPETITION_DETECTION = {
	enabled: false,
	checkReasoning: true,
	checkText: false,
	minChars: 512,
	minPeriod: 8,
	maxPeriod: 256,
	repeats: 4,
};

const SETTINGS: SystemSettings = {
	publicUrl: null,
	clockWarn: "60s",
	retention: { tasks: "90d", audit: "180d", piTasks: "7d" },
	webauthn: { rpId: null, rpName: "ClusterRightHand", origins: [] },
	auth: { captcha: "cap", argon2Concurrency: 2, argon2Queue: 32 },
	realIpHeader: null,
	library: {
		user: { files: 256, fileBytes: 32 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 },
		userGroup: { files: 0, fileBytes: 0, totalBytes: 0 },
	},
	attachments: { inlineTextBytes: 32768, inlineTotalBytes: 65536 },
	imageCache: { diskBytes: 1073741824, ttl: "7d" },
	directoryCopy: { files: 256, bytes: 268435456 },
	skills: { maxPerUser: 64 },
	jobs: { maxConsecutiveWakes: 3, maxRunning: 16 },
	repetitionDetection: REPETITION_DETECTION,
	pty: {
		enabled: true,
		maxPerNode: 8,
		maxTotal: 64,
		maxPerSession: 4,
		agentIdleTimeoutMax: "1h",
		watchTimeoutMax: "10m",
		scrollbackBytes: 1024 * 1024,
		guestEnabled: true,
		maxGuests: 16,
		maxGuestsPerUser: 4,
	},
	metrics: {
		enabled: true,
		interval: 60,
		retention: { l1: "24h", l2: "7d", l3: "30d", l4: "365d" },
	},
};

const DEFAULTS: SystemSettings = {
	publicUrl: null,
	clockWarn: "60s",
	retention: { tasks: "90d", audit: "180d", piTasks: "7d" },
	webauthn: { rpId: null, rpName: "ClusterRightHand", origins: [] },
	auth: { captcha: "cap", argon2Concurrency: 2, argon2Queue: 32 },
	realIpHeader: null,
	library: {
		user: { files: 256, fileBytes: 32 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 },
		userGroup: { files: 0, fileBytes: 0, totalBytes: 0 },
	},
	attachments: { inlineTextBytes: 32768, inlineTotalBytes: 65536 },
	imageCache: { diskBytes: 1073741824, ttl: "7d" },
	directoryCopy: { files: 256, bytes: 268435456 },
	skills: { maxPerUser: 64 },
	jobs: { maxConsecutiveWakes: 10, maxRunning: 32 },
	repetitionDetection: REPETITION_DETECTION,
	pty: {
		enabled: true,
		maxPerNode: 8,
		maxTotal: 64,
		maxPerSession: 4,
		agentIdleTimeoutMax: "1h",
		watchTimeoutMax: "10m",
		scrollbackBytes: 1024 * 1024,
		guestEnabled: true,
		maxGuests: 16,
		maxGuestsPerUser: 4,
	},
	metrics: {
		enabled: true,
		interval: 60,
		retention: { l1: "24h", l2: "7d", l3: "30d", l4: "365d" },
	},
};

const NEWEST_KEY: SigningKey = {
	id: "key-new",
	publicKey: "ssh-ed25519 AAAANEWKEY crhs-signing",
	fingerprint: "SHA256:newest-key",
	createdAt: "2026-02-01T10:00:00.000Z",
	trustedBy: [{ nodeId: "node-1", nodeName: "web-1", kinds: ["execute", "cosign"] }],
};

const OLDER_KEY: SigningKey = {
	id: "key-old",
	publicKey: "ssh-ed25519 AAAAOLDKEY crhs-signing",
	fingerprint: "SHA256:older-key",
	createdAt: "2026-01-01T10:00:00.000Z",
	trustedBy: [],
};

interface Call {
	url: string;
	method: string;
	body: unknown;
}

function json(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

function mergeSettings(settings: SystemSettings, patch: Record<string, unknown>): SystemSettings {
	return {
		...settings,
		...(patch.publicUrl !== undefined ? { publicUrl: patch.publicUrl as string | null } : {}),
		...(patch.clockWarn !== undefined ? { clockWarn: patch.clockWarn as string } : {}),
		...(patch.realIpHeader !== undefined ? { realIpHeader: patch.realIpHeader as string | null } : {}),
		...(patch.jobs !== undefined ? { jobs: { ...settings.jobs, ...(patch.jobs as object) } } : {}),
		...(patch.repetitionDetection !== undefined
			? { repetitionDetection: { ...settings.repetitionDetection, ...(patch.repetitionDetection as object) } }
			: {}),
		...(patch.retention !== undefined ? { retention: { ...settings.retention, ...(patch.retention as object) } } : {}),
		...(patch.webauthn !== undefined ? { webauthn: { ...settings.webauthn, ...(patch.webauthn as object) } } : {}),
		...(patch.auth !== undefined ? { auth: { ...settings.auth, ...(patch.auth as object) } } : {}),
		...(patch.library !== undefined
			? {
					library: {
						user: { ...settings.library.user, ...((patch.library as { user?: object }).user ?? {}) },
						userGroup: {
							...settings.library.userGroup,
							...((patch.library as { userGroup?: object }).userGroup ?? {}),
						},
					},
				}
			: {}),
	};
}

function mockApi({
	settings = SETTINGS,
	keys = [NEWEST_KEY, OLDER_KEY],
}: {
	settings?: SystemSettings;
	keys?: SigningKey[];
} = {}) {
	const state = { settings: structuredClone(settings), keys: structuredClone(keys) };
	const calls: Call[] = [];
	let patchResponse: ((body: Record<string, unknown>) => Response) | undefined;
	let deleteResponse: ((id: string, body: Record<string, unknown>) => Response | null) | undefined;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input), "http://localhost").pathname;
			const method = init?.method ?? "GET";
			const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
			calls.push({ url, method, body });
			if (url === "/api/settings" && method === "GET") {
				return json({ settings: state.settings, defaults: DEFAULTS });
			}
			if (url === "/api/settings" && method === "PATCH") {
				if (patchResponse !== undefined) return patchResponse(body ?? {});
				state.settings = mergeSettings(state.settings, body ?? {});
				return json({ settings: state.settings });
			}
			if (url === "/api/privilege/signing-keys" && method === "GET") {
				return json({ keys: state.keys });
			}
			if (url === "/api/privilege/signing-keys" && method === "POST") {
				const key: SigningKey = {
					...NEWEST_KEY,
					id: "key-created",
					trustedBy: [],
					createdAt: "2026-03-01T10:00:00.000Z",
				};
				state.keys = [key, ...state.keys];
				return json({ key }, 201);
			}
			const deletion = /^\/api\/privilege\/signing-keys\/([^/]+)$/.exec(url);
			if (deletion !== null && method === "DELETE") {
				const id = decodeURIComponent(deletion[1] ?? "");
				const override = deleteResponse?.(id, body ?? {});
				if (override !== undefined && override !== null) return override;
				state.keys = state.keys.filter((key) => key.id !== id);
				return json({ ok: true });
			}
			return json({});
		}),
	);
	return {
		calls,
		state,
		setPatchResponse: (handler: (body: Record<string, unknown>) => Response) => {
			patchResponse = handler;
		},
		setDeleteResponse: (handler: (id: string, body: Record<string, unknown>) => Response | null) => {
			deleteResponse = handler;
		},
	};
}

async function renderPage() {
	await renderWithRouter(<SystemSettingsPage />);
	return screen.findByRole("heading", { name: "System settings" });
}

function section(testId: string): HTMLElement {
	return screen.getByTestId(testId);
}

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("SystemSettingsPage", () => {
	test("loads every section with the current values and defaults", async () => {
		mockApi();
		await renderPage();

		for (const name of [
			"General",
			"Sign-in",
			"Passkeys",
			"Data retention",
			"Terminals",
			"Jobs",
			"Repetition detection",
			"Authorization signing keys",
		]) {
			expect(screen.getByRole("heading", { name })).toBeVisible();
		}
		expect(within(section("general-section")).getByLabelText("Public URL")).toHaveValue("");
		expect(within(section("general-section")).getByLabelText("Clock warning threshold")).toHaveValue("60s");
		expect(within(section("general-section")).getByText(/Default: 60s/)).toBeVisible();

		expect(within(section("sign-in-section")).getByLabelText("Captcha")).toHaveTextContent("Cap proof of work");
		expect(within(section("sign-in-section")).getByLabelText("Argon2 concurrency")).toHaveValue(2);
		expect(within(section("sign-in-section")).getByLabelText("Argon2 queue")).toHaveValue(32);

		const library = section("library-defaults-section");
		expect(within(library).getByLabelText("One file for new users")).toHaveValue("32 MiB");
		expect(within(library).getByLabelText("Total size for new users")).toHaveValue("256 MiB");
		expect(within(library).getByLabelText("One file for new groups")).toHaveValue("0");
		expect(within(library).getByLabelText("Total size for new groups")).toHaveValue("0");
		const attachments = section("attachments-section");
		expect(within(attachments).getByLabelText("Largest file to inline")).toHaveValue("32 KiB");
		expect(within(attachments).getByLabelText("Most inlined per message")).toHaveValue("64 KiB");
		expect(within(section("image-cache-section")).getByLabelText("Cache size on disk")).toHaveValue("1 GiB");

		// The newest key comes first and is marked; it is the one crhs signs with. The table shows
		// only how many nodes trust a key; their names are in the delete dialog.
		await screen.findByRole("table", { name: "Authorization signing keys" });
		const rows = within(screen.getByRole("table", { name: "Authorization signing keys" })).getAllByRole("row");
		const newest = rows[1];
		if (newest === undefined) throw new Error("no newest key row");
		expect(newest).toHaveTextContent("SHA256:newest-key");
		expect(newest).toHaveTextContent("Newest");
		expect(newest).toHaveTextContent("1 node");
		expect(within(newest).queryByRole("link")).not.toBeInTheDocument();

		const older = rows[2];
		if (older === undefined) throw new Error("no older key row");
		expect(older).toHaveTextContent("None");
		expect(older).not.toHaveTextContent("Newest");
	});

	test("saves repetition detection separately from the other settings", async () => {
		const { calls } = mockApi();
		await renderPage();
		const group = within(section("repetition-detection-section"));
		const enabled = group.getByRole("checkbox", { name: "Enable repetition detection" });
		expect(enabled).not.toBeChecked();
		const user = userEvent.setup();
		await user.click(enabled);
		const threshold = group.getByRole("spinbutton", { name: "Characters before checking" });
		await user.clear(threshold);
		await user.type(threshold, "256");
		const save = group.getByRole("button", { name: "Save" });
		await user.click(save);
		await waitFor(() => expect(save).toBeDisabled());
		expect(calls.filter(({ method }) => method === "PATCH")).toEqual([
			{
				url: "/api/settings",
				method: "PATCH",
				body: {
					repetitionDetection: { ...REPETITION_DETECTION, enabled: true, minChars: 256 },
				},
			},
		]);
	});

	test("shows the Chinese section names", async () => {
		mockApi();
		await renderWithRouter(<SystemSettingsPage />, "zh-CN");

		expect(await screen.findByRole("heading", { name: "系统设置" })).toBeVisible();
		for (const name of ["常规", "登录", "Passkey", "数据保留", "资料库默认值", "后台作业", "授权签名密钥"]) {
			expect(screen.getByRole("heading", { name })).toBeVisible();
		}
	});

	test("saves only the General section's fields", async () => {
		const api = mockApi();
		await renderPage();
		const general = section("general-section");
		const save = within(general).getByRole("button", { name: "Save" });
		expect(save).toBeDisabled();

		await userEvent.type(within(general).getByLabelText("Public URL"), "https://crh.example.com");
		await userEvent.type(within(general).getByLabelText("Real client IP header"), "X-Forwarded-For");
		expect(await within(general).findByText(/must overwrite this header/)).toBeVisible();
		await userEvent.clear(within(general).getByLabelText("Clock warning threshold"));
		await userEvent.type(within(general).getByLabelText("Clock warning threshold"), "5m");
		expect(save).toBeEnabled();
		await userEvent.click(save);

		await waitFor(() => expect(api.calls.some((call) => call.method === "PATCH")).toBe(true));
		const patch = api.calls.find((call) => call.method === "PATCH");
		expect(patch?.body).toEqual({
			publicUrl: "https://crh.example.com",
			realIpHeader: "X-Forwarded-For",
			clockWarn: "5m",
		});
		await waitFor(() => expect(save).toBeDisabled());
	});

	test("saves only the Sign-in section's fields and warns about risky choices", async () => {
		const api = mockApi();
		await renderPage();
		const signIn = section("sign-in-section");

		await userEvent.click(within(signIn).getByLabelText("Captcha"));
		await userEvent.click(await screen.findByRole("option", { name: "No captcha" }));
		expect(await screen.findByText(/sign-in has no proof of work/)).toBeVisible();

		expect(within(signIn).queryByLabelText("Real client IP header")).toBeNull();
		await userEvent.clear(within(signIn).getByLabelText("Argon2 concurrency"));
		await userEvent.type(within(signIn).getByLabelText("Argon2 concurrency"), "4");
		await userEvent.clear(within(signIn).getByLabelText("Argon2 queue"));
		await userEvent.type(within(signIn).getByLabelText("Argon2 queue"), "8");
		await userEvent.click(within(signIn).getByRole("button", { name: "Save" }));

		await waitFor(() => expect(api.calls.some((call) => call.method === "PATCH")).toBe(true));
		expect(api.calls.find((call) => call.method === "PATCH")?.body).toEqual({
			auth: { captcha: "none", argon2Concurrency: 4, argon2Queue: 8 },
		});
	});

	test("shows the Jobs section's current values and defaults", async () => {
		mockApi();
		await renderPage();
		const jobs = section("jobs-section");

		expect(within(jobs).getByLabelText("Completion notice wakes")).toHaveValue(3);
		expect(within(jobs).getByLabelText("Jobs per session")).toHaveValue(16);
		expect(within(jobs).getByText(/Default: 10\./)).toBeVisible();
		expect(within(jobs).getByText(/Default: 32\./)).toBeVisible();
	});

	test("saves only the Jobs section's fields", async () => {
		const api = mockApi();
		await renderPage();
		const jobs = section("jobs-section");

		const wakes = within(jobs).getByLabelText("Completion notice wakes");
		await userEvent.clear(wakes);
		await userEvent.type(wakes, "4");
		const running = within(jobs).getByLabelText("Jobs per session");
		await userEvent.clear(running);
		await userEvent.type(running, "8");
		await userEvent.click(within(jobs).getByRole("button", { name: "Save" }));

		await waitFor(() => expect(api.calls.some((call) => call.method === "PATCH")).toBe(true));
		expect(api.calls.find((call) => call.method === "PATCH")?.body).toEqual({
			jobs: { maxConsecutiveWakes: 4, maxRunning: 8 },
		});
	});

	test("does not save an empty Jobs field", async () => {
		const api = mockApi();
		await renderPage();
		const jobs = section("jobs-section");

		await userEvent.clear(within(jobs).getByLabelText("Jobs per session"));
		await userEvent.click(within(jobs).getByRole("button", { name: "Save" }));

		expect(await within(jobs).findByText("Enter a whole number of 0 or more.")).toBeVisible();
		expect(api.calls.some((call) => call.method === "PATCH")).toBe(false);
	});

	test("edits the Passkey origins list and saves only the Passkeys section", async () => {
		const api = mockApi();
		await renderPage();
		const passkeys = section("passkeys-section");

		await userEvent.type(within(passkeys).getByLabelText("Relying party ID"), "crh.example.com");
		await userEvent.click(within(passkeys).getByTestId("add-origin"));
		await userEvent.type(within(passkeys).getByLabelText("Allowed origin 1"), "https://crh.example.com");
		await userEvent.click(within(passkeys).getByRole("button", { name: "Save" }));

		await waitFor(() => expect(api.calls.some((call) => call.method === "PATCH")).toBe(true));
		expect(api.calls.find((call) => call.method === "PATCH")?.body).toEqual({
			webauthn: {
				rpId: "crh.example.com",
				rpName: "ClusterRightHand",
				origins: ["https://crh.example.com"],
			},
		});
	});

	test("saves durations and Keep forever in the Data retention section", async () => {
		const api = mockApi();
		await renderPage();
		const retention = section("retention-section");

		await userEvent.clear(within(retention).getByLabelText("Tasks"));
		await userEvent.type(within(retention).getByLabelText("Tasks"), "30d");
		const audit = within(retention).getByLabelText("Audit events").closest('[data-slot="field"]');
		if (!(audit instanceof HTMLElement)) throw new Error("no audit field");
		await userEvent.click(within(audit).getByRole("checkbox", { name: "Keep forever" }));
		expect(within(retention).getByLabelText("Audit events")).toBeDisabled();
		await userEvent.clear(within(retention).getByLabelText("Agent tool records"));
		await userEvent.type(within(retention).getByLabelText("Agent tool records"), "1d");
		await userEvent.click(within(retention).getByRole("button", { name: "Save" }));

		await waitFor(() => expect(api.calls.some((call) => call.method === "PATCH")).toBe(true));
		expect(api.calls.find((call) => call.method === "PATCH")?.body).toEqual({
			retention: { tasks: "30d", audit: "off", piTasks: "1d" },
		});
	});

	test("shows a server validation error inline beside the field", async () => {
		const api = mockApi();
		api.setPatchResponse(() =>
			json({ error: "invalid settings", fields: { publicUrl: "public_url must not have a query or fragment" } }, 400),
		);
		await renderPage();
		const general = section("general-section");

		await userEvent.type(within(general).getByLabelText("Public URL"), "https://crh.example.com/?x=1");
		await userEvent.click(within(general).getByRole("button", { name: "Save" }));

		expect(await within(general).findByText("public_url must not have a query or fragment")).toBeVisible();
	});

	test("saves only the Library defaults section's fields", async () => {
		const api = mockApi();
		await renderPage();
		const library = section("library-defaults-section");

		await userEvent.clear(within(library).getByLabelText("Files for new users"));
		await userEvent.type(within(library).getByLabelText("Files for new users"), "10");
		await userEvent.clear(within(library).getByLabelText("One file for new users"));
		await userEvent.type(within(library).getByLabelText("One file for new users"), "48M");
		await userEvent.clear(within(library).getByLabelText("Files for new groups"));
		await userEvent.type(within(library).getByLabelText("Files for new groups"), "2");
		await userEvent.clear(within(library).getByLabelText("Total size for new groups"));
		await userEvent.type(within(library).getByLabelText("Total size for new groups"), "1G");
		await userEvent.click(within(library).getByRole("button", { name: "Save" }));

		await waitFor(() => expect(api.calls.some((call) => call.method === "PATCH")).toBe(true));
		expect(api.calls.find((call) => call.method === "PATCH")?.body).toEqual({
			library: {
				user: { files: 10, fileBytes: 48 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 },
				userGroup: { files: 2, fileBytes: 0, totalBytes: 1024 ** 3 },
			},
		});
	});

	test("does not save an unparseable size", async () => {
		const api = mockApi();
		await renderPage();
		const library = section("library-defaults-section");

		await userEvent.clear(within(library).getByLabelText("One file for new users"));
		await userEvent.type(within(library).getByLabelText("One file for new users"), "a lot");
		await userEvent.click(within(library).getByRole("button", { name: "Save" }));

		expect(await within(library).findByText("Enter a size such as 32M or 1048576.")).toBeVisible();
		expect(api.calls.some((call) => call.method === "PATCH")).toBe(false);
	});

	test("adds a signing key and shows its public key line to copy", async () => {
		const api = mockApi();
		await renderPage();

		await userEvent.click(screen.getByTestId("add-signing-key"));
		const dialog = await screen.findByRole("dialog", { name: "Add authorization signing key" });
		// There is nothing to fill in: a key is identified by its fingerprint.
		expect(within(dialog).queryByLabelText("Name")).not.toBeInTheDocument();
		await userEvent.click(within(dialog).getByRole("button", { name: "Add authorization signing key" }));

		const created = await screen.findByTestId("signing-key-created");
		expect(screen.getByRole("dialog", { name: "Authorization signing key added" })).toBeVisible();
		expect(within(created).getByText("ssh-ed25519 AAAANEWKEY crhs-signing")).toBeVisible();
		expect(within(created).getByText("SHA256:newest-key")).toBeVisible();
		expect(within(created).getByRole("button", { name: "Copy and close" })).toBeVisible();
		expect(api.calls.find((call) => call.method === "POST")?.body).toEqual({});
		expect(api.state.keys[0]).not.toHaveProperty("name");
	});

	test("a delete blocked by a trusting node offers Delete anyway after a 409", async () => {
		const api = mockApi();
		api.setDeleteResponse((_id, body) =>
			body.force === true
				? null
				: json(
						{
							error: "1 node(s) still trust this key",
							nodes: [{ nodeId: "node-1", nodeName: "web-1", kinds: ["execute"] }],
						},
						409,
					),
		);
		await renderPage();

		await userEvent.click(
			await screen.findByRole("button", { name: "Delete authorization signing key SHA256:newest-key" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Delete authorization signing key?" });
		// The fingerprint wraps instead of widening the dialog, and a trusting node's link truncates.
		expect(within(dialog).getByText("SHA256:newest-key")).toHaveClass("break-all");
		expect(within(dialog).getByTestId("signing-key-trusted-nodes")).toHaveTextContent("web-1");
		await userEvent.click(within(dialog).getByRole("button", { name: "Delete" }));

		expect(await screen.findByRole("dialog", { name: "Authorization signing key still trusted" })).toBeVisible();
		expect(screen.getByTestId("signing-key-trusted-nodes")).toHaveTextContent("web-1");
		await userEvent.click(screen.getByRole("button", { name: "Delete anyway" }));

		await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
		const deletes = api.calls.filter((call) => call.method === "DELETE");
		expect(deletes.map((call) => call.body)).toEqual([{}, { force: true }]);
		await waitFor(() => expect(screen.queryByText("SHA256:newest-key")).not.toBeInTheDocument());
	});

	test("a delete dialog lists at most three trusting nodes and summarises the rest", async () => {
		const many = {
			...NEWEST_KEY,
			id: "key-many",
			fingerprint: "SHA256:many-key",
			trustedBy: Array.from({ length: 5 }, (_, index) => ({
				nodeId: `node-${index + 1}`,
				nodeName: `node-${index + 1}`,
				kinds: ["execute" as const],
			})),
		};
		mockApi({ keys: [many] });
		await renderPage();

		await userEvent.click(
			await screen.findByRole("button", { name: "Delete authorization signing key SHA256:many-key" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Delete authorization signing key?" });
		const list = within(dialog).getByTestId("signing-key-trusted-nodes");
		expect(within(list).getAllByRole("link")).toHaveLength(3);
		expect(within(list).getByRole("link", { name: "node-1" })).toHaveClass("truncate");
		expect(within(list).getByRole("link", { name: "node-1" })).toHaveAttribute("title", "node-1");
		expect(within(list).queryByRole("link", { name: "node-4" })).not.toBeInTheDocument();
		expect(list).toHaveTextContent("and 2 more");
	});

	test("deleting the last key warns that crhs can no longer sign for any node", async () => {
		mockApi({ keys: [NEWEST_KEY] });
		await renderPage();

		await userEvent.click(
			await screen.findByRole("button", { name: "Delete authorization signing key SHA256:newest-key" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Delete authorization signing key?" });
		expect(
			within(dialog).getByText("This is the last authorization signing key: crhs will no longer sign for any node."),
		).toBeVisible();
	});
});
