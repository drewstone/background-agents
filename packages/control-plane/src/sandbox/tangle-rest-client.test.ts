import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTangleRestClient,
  TangleApiError,
  TangleNotFoundError,
  type TangleRestConfig,
} from "./tangle-rest-client";

const config: TangleRestConfig = {
  apiUrl: "https://sandbox.tangle.tools",
  apiKey: "sk-tan-test",
  environment: "universal",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const runningSandbox = {
  id: "sbx-1",
  status: "running",
  createdAt: "2030-01-02T03:04:05.000Z",
  expiresAt: "2030-01-02T05:04:05.000Z",
};

describe("TangleRestClient", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("creates a sandbox with agent disabled and waits until it is running", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/sandboxes") && init?.method === "POST") {
        return jsonResponse({ ...runningSandbox, status: "provisioning" }, 201);
      }
      if (url.endsWith("/v1/sandboxes/sbx-1")) {
        return jsonResponse(runningSandbox);
      }
      throw new Error(`unexpected ${init?.method} ${url}`);
    });
    vi.stubGlobal("fetch", fetchSpy);

    const client = createTangleRestClient(config);
    const sandbox = await client.createSandbox({
      idempotencyKey: "sess:sbx",
      env: { SANDBOX_AUTH_TOKEN: "secret-token" },
    });

    expect(sandbox.status).toBe("running");
    const createCall = fetchSpy.mock.calls[0];
    expect(String(createCall?.[0])).toBe("https://sandbox.tangle.tools/v1/sandboxes");
    expect(createCall?.[1]?.headers).toMatchObject({
      Authorization: "Bearer sk-tan-test",
      "Idempotency-Key": "sess:sbx",
    });
    expect(JSON.parse(String(createCall?.[1]?.body))).toMatchObject({
      agent: false,
      environment: "universal",
      idempotencyKey: "sess:sbx",
    });
  });

  it("maps a 404 to TangleNotFoundError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ code: "NOT_FOUND", message: "missing" }, 404))
    );
    const client = createTangleRestClient(config);
    await expect(client.getSandbox("missing")).rejects.toBeInstanceOf(TangleNotFoundError);
  });

  it("scrubs create env values out of API errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ message: "bad secret-token" }, 400))
    );
    const client = createTangleRestClient(config);
    await expect(
      client.createSandbox({
        idempotencyKey: "k",
        env: { SANDBOX_AUTH_TOKEN: "secret-token" },
      })
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(TangleApiError);
      expect((error as TangleApiError).message).not.toContain("secret-token");
      return true;
    });
  });

  it("creates a preview link through the runtime route", async () => {
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      jsonResponse({ previewLink: { url: "https://sandbox-sbx-1-8081.tangle.sh" } }, 201)
    );
    vi.stubGlobal("fetch", fetchSpy);
    const client = createTangleRestClient(config);
    await expect(client.createPreviewLink("sbx-1", 8081)).resolves.toBe(
      "https://sandbox-sbx-1-8081.tangle.sh"
    );
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      "https://sandbox.tangle.tools/v1/sandboxes/sbx-1/runtime/preview-links"
    );
  });

  it("creates a template from a snapshot", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse(
          {
            template: {
              id: "tmpl-1",
              name: "base",
              snapshotId: "snap-1",
              sourceSandboxId: "sbx-1",
            },
          },
          201
        )
      )
    );
    const client = createTangleRestClient(config);
    await expect(
      client.createTemplate({
        name: "base",
        snapshotId: "snap-1",
        sourceSandboxId: "sbx-1",
      })
    ).resolves.toBe("tmpl-1");
  });
});
