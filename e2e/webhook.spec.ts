import { createHmac } from "node:crypto";
import { type APIRequestContext, expect, test } from "@playwright/test";
import {
	addProjectMember,
	authRequest,
	BASE_URL,
	cleanupProjectsByPrefix,
	cleanupUsersByPrefix,
	createProject,
	createUserWithPassword,
	newRunId,
	projectRoleIdByName,
	RESTRICTED_PASSWORD,
	signIn,
} from "../../tests/helpers/e2e-api";
import { createTask, pluginUrl } from "../../tests/helpers/plugin";

const PLUGIN_ID = "com.paca.webhook";
const PREFIX = "E2E_WEBHOOK_";
const RUN_ID = newRunId();
const RECEIVER = "https://webhook.e2e.test";
const RECEIVED_URL = "http://127.0.0.1:9445/";

interface Delivery {
	path: string;
	headers: Record<string, string>;
	body: string;
}

const hooksUrl = (projectId: string) =>
	pluginUrl(PLUGIN_ID, `/projects/${projectId}/webhooks`);

async function seed(request: APIRequestContext, name: string) {
	await authRequest(request);
	return createProject(request, `${PREFIX}${name}_${RUN_ID}`);
}

async function received(
	request: APIRequestContext,
	path: string,
): Promise<Delivery[]> {
	const all: Delivery[] = await (await request.get(RECEIVED_URL)).json();
	return all.filter((delivery) => delivery.path === path);
}

async function createHook(
	request: APIRequestContext,
	projectId: string,
	data: { url: string; events: string[]; secret?: string },
): Promise<string> {
	const response = await request.post(hooksUrl(projectId), { data });
	expect(response.status(), await response.text()).toBe(201);
	return (await response.json()).data.id;
}

test.describe("Webhook plugin", () => {
	test.afterAll(async ({ request }) => {
		await cleanupProjectsByPrefix(request, PREFIX);
		await cleanupUsersByPrefix(request, PREFIX);
	});

	test("adds a webhook in project settings, tests it and removes it", async ({
		page,
		request,
	}) => {
		const projectId = await seed(request, "ui");
		const path = `/ui-${RUN_ID}`;
		await signIn(page);
		await page.goto(`${BASE_URL}/projects/${projectId}/settings`);
		await page.getByRole("button", { name: "Webhooks" }).first().click();

		await page
			.getByRole("button", { name: /Add.*webhook/ })
			.first()
			.click();
		const url = page.getByPlaceholder("https://example.com/webhooks/paca");
		await url.fill("http://webhook.e2e.test/plain");
		await page.getByRole("button", { name: "Add webhook" }).click();
		await expect(page.getByText("Enter a valid https:// URL.")).toBeVisible();
		await url.fill(`${RECEIVER}${path}`);
		await page.getByRole("button", { name: "Add webhook" }).click();
		await expect(page.getByText(`${RECEIVER}${path}`)).toBeVisible();

		await page.getByRole("button", { name: "Send test event" }).click();
		await expect(page.getByText("Delivered (HTTP 200)")).toBeVisible();
		expect(await received(request, path)).toHaveLength(1);

		const listed = await (await request.get(hooksUrl(projectId))).json();
		const id = listed.data[0].id;
		const deleted = await request.delete(`${hooksUrl(projectId)}/${id}`);
		expect(deleted.ok()).toBeTruthy();
		await page.reload();
		await page.getByRole("button", { name: "Webhooks" }).first().click();
		await expect(page.getByText(`${RECEIVER}${path}`)).toHaveCount(0);
	});

	test("delivers a signed payload when a task is created", async ({
		request,
	}) => {
		const projectId = await seed(request, "signed");
		const path = `/signed-${RUN_ID}`;
		const secret = "e2e-signing-secret";
		const id = await createHook(request, projectId, {
			url: `${RECEIVER}${path}`,
			events: ["task.created"],
			secret,
		});
		// The secret is write only.
		const stored = await request.get(`${hooksUrl(projectId)}/${id}`);
		expect(await stored.text()).not.toContain(secret);

		await createTask(request, projectId, `${PREFIX}announced`);
		await expect
			.poll(async () => (await received(request, path)).length, {
				timeout: 30_000,
			})
			.toBe(1);

		const [delivery] = await received(request, path);
		expect(delivery.body).toContain(`${PREFIX}announced`);
		const signature = createHmac("sha256", secret)
			.update(delivery.body)
			.digest("hex");
		expect(delivery.headers["x-paca-signature"]).toBe(`sha256=${signature}`);
	});

	test("records a failed delivery and sends nothing once disabled", async ({
		request,
	}) => {
		const projectId = await seed(request, "failing");
		const path = `/fail-${RUN_ID}`;
		const id = await createHook(request, projectId, {
			url: `${RECEIVER}${path}`,
			events: ["task.created"],
		});

		const tested = await request.post(`${hooksUrl(projectId)}/${id}/test`);
		expect((await tested.json()).data).toMatchObject({
			success: false,
			status_code: 500,
		});
		const deliveries = await request.get(
			`${hooksUrl(projectId)}/${id}/deliveries`,
		);
		expect((await deliveries.json()).data).toHaveLength(1);

		const disabled = await request.patch(`${hooksUrl(projectId)}/${id}`, {
			data: { enabled: false },
		});
		expect(disabled.ok()).toBeTruthy();
		// A second, enabled hook shows the event has been handled.
		const control = `/control-${RUN_ID}`;
		await createHook(request, projectId, {
			url: `${RECEIVER}${control}`,
			events: ["task.created"],
		});
		await createTask(request, projectId, `${PREFIX}quiet`);
		await expect
			.poll(async () => (await received(request, control)).length, {
				timeout: 30_000,
			})
			.toBe(1);
		expect(await received(request, path)).toHaveLength(1);
	});

	test("cannot be pointed at the stack's internal services", async ({
		request,
	}) => {
		const projectId = await seed(request, "ssrf");
		const id = await createHook(request, projectId, {
			url: "https://rustfs:9000/",
			events: ["task.created"],
		});
		const tested = await request.post(`${hooksUrl(projectId)}/${id}/test`);
		const delivery = (await tested.json()).data;
		expect(delivery.success).toBeFalsy();
		expect(delivery.error).toMatch(/not permitted|private|blocked/i);
	});

	test("only project members with webhook:manage can see or change webhooks", async ({
		page,
		request,
		playwright,
	}) => {
		const projectId = await seed(request, "rbac");
		const username = `${PREFIX}viewer_${RUN_ID}`;
		const userId = await createUserWithPassword(request, playwright, {
			username,
			fullName: "Webhook Viewer",
		});
		await addProjectMember(request, projectId, userId, [
			await projectRoleIdByName(request, projectId, "Viewer"),
		]);
		await signIn(page, username, RESTRICTED_PASSWORD);

		expect((await page.request.get(hooksUrl(projectId))).status()).toBe(403);
		const created = await page.request.post(hooksUrl(projectId), {
			data: { url: `${RECEIVER}/nope`, events: ["task.created"] },
		});
		expect(created.status()).toBe(403);
		await page.goto(`${BASE_URL}/projects/${projectId}/settings`);
		// The settings navigation is up before the absence means anything.
		await expect(
			page.getByRole("button", { name: "General" }).first(),
		).toBeVisible();
		await expect(page.getByRole("button", { name: "Webhooks" })).toHaveCount(0);
	});
});
