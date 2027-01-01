import { describe, it, expect, vi, beforeEach } from "vitest";
import { computeHmacHex } from "@open-inspect/shared/auth";
import {
  TangleSandboxProvider,
  TANGLE_DEFAULT_CODE_SERVER_PORT,
  TANGLE_ENTRYPOINT_COMMAND,
} from "./tangle-provider";
import {
  baseCreateConfig,
  createEnv,
  mockClient,
  providerConfig,
  tangleSandbox,
} from "./tangle-provider.test-helpers";
import { PrebuiltImageUnavailableError, SandboxProviderError } from "../provider";
import { TangleApiError, TangleConflictError, TangleNotFoundError } from "../tangle-rest-client";

describe("TangleSandboxProvider", () => {
  beforeEach(() => vi.clearAllMocks());

  it("creates a sandbox, starts the runtime, and returns preview URLs", async () => {
    const client = mockClient();
    const provider = new TangleSandboxProvider(client, providerConfig);
    const result = await provider.createSandbox(baseCreateConfig);

    expect(result.providerObjectId).toBe("tangle-id");
    expect(result.codeServerUrl).toBe(`https://preview.test/${TANGLE_DEFAULT_CODE_SERVER_PORT}`);
    const expected = (await computeHmacHex("code-server:sandbox-logical", "secret")).slice(0, 32);
    expect(result.codeServerPassword).toBe(expected);
    expect(result.lifetime).toMatchObject({
      kind: "finite",
      expiresAtMs: Date.parse("2030-01-02T05:04:05.000Z"),
      source: "provider",
    });
    expect(client.spawnProcess).toHaveBeenCalledWith("tangle-id", TANGLE_ENTRYPOINT_COMMAND);
    expect(createEnv(client)).toMatchObject({
      HOME: "/home/agent",
      SANDBOX_ID: "sandbox-logical",
      CODE_SERVER_PORT: String(TANGLE_DEFAULT_CODE_SERVER_PORT),
    });
    expect(vi.mocked(client.createSandbox).mock.calls[0][0]).toMatchObject({
      idempotencyKey: "sess-1:sandbox-logical",
      maxLifetimeSeconds: 1800,
    });
  });

  it("boots a prebuilt image from its template id", async () => {
    const client = mockClient();
    const provider = new TangleSandboxProvider(client, providerConfig);
    await provider.createSandbox({ ...baseCreateConfig, prebuiltImageId: "tmpl-9" });
    expect(vi.mocked(client.createSandbox).mock.calls[0][0].templateId).toBe("tmpl-9");
    expect(createEnv(client).FROM_REPO_IMAGE).toBe("true");
  });

  it("maps a missing prebuilt template to PrebuiltImageUnavailableError", async () => {
    const client = mockClient({
      createSandbox: vi.fn(async () => {
        throw new TangleNotFoundError("missing");
      }),
    });
    const provider = new TangleSandboxProvider(client, providerConfig);
    await expect(
      provider.createSandbox({ ...baseCreateConfig, prebuiltImageId: "gone" })
    ).rejects.toBeInstanceOf(PrebuiltImageUnavailableError);
  });

  it("rejects the reserved Tangle port 8080", async () => {
    const provider = new TangleSandboxProvider(mockClient(), providerConfig);
    await expect(
      provider.createSandbox({
        ...baseCreateConfig,
        sandboxSettings: { codeServerPort: 8080 },
      })
    ).rejects.toThrow(/reserved by Tangle/);
  });

  it("deletes the sandbox when the entrypoint cannot start", async () => {
    const client = mockClient({
      spawnProcess: vi.fn(async () => {
        throw new TangleApiError("spawn failed", 500);
      }),
    });
    const provider = new TangleSandboxProvider(client, providerConfig);
    await expect(provider.createSandbox(baseCreateConfig)).rejects.toBeInstanceOf(
      SandboxProviderError
    );
    expect(client.deleteSandbox).toHaveBeenCalledWith("tangle-id");
  });

  it("resumes a stopped sandbox and starts the runtime again", async () => {
    const client = mockClient();
    const provider = new TangleSandboxProvider(client, providerConfig);
    const result = await provider.resumeSandbox({
      providerObjectId: "tangle-id",
      sessionId: "sess-1",
      sandboxId: "sandbox-logical",
      codeServerEnabled: true,
    });
    expect(result.success).toBe(true);
    expect(client.resumeSandbox).toHaveBeenCalledWith("tangle-id");
    expect(client.spawnProcess).toHaveBeenCalledWith("tangle-id", TANGLE_ENTRYPOINT_COMMAND);
  });

  it("asks for a fresh sandbox when Tangle no longer has it", async () => {
    const client = mockClient({
      getSandbox: vi.fn(async () => {
        throw new TangleNotFoundError("gone");
      }),
    });
    const provider = new TangleSandboxProvider(client, providerConfig);
    await expect(
      provider.resumeSandbox({
        providerObjectId: "tangle-id",
        sessionId: "sess-1",
        sandboxId: "sandbox-logical",
      })
    ).resolves.toMatchObject({ success: false, shouldSpawnFresh: true });
  });

  it("asks for a fresh sandbox when resume requires withheld env", async () => {
    const client = mockClient({
      resumeSandbox: vi.fn(async () => {
        throw new TangleConflictError("missing env", "RESUME_ENV_REQUIRED");
      }),
    });
    const provider = new TangleSandboxProvider(client, providerConfig);
    await expect(
      provider.resumeSandbox({
        providerObjectId: "tangle-id",
        sessionId: "sess-1",
        sandboxId: "sandbox-logical",
      })
    ).resolves.toMatchObject({ success: false, shouldSpawnFresh: true });
  });

  it("stops a sandbox for preserve and deletes it for destroy", async () => {
    const client = mockClient();
    const provider = new TangleSandboxProvider(client, providerConfig);
    await expect(
      provider.stopSandbox({
        providerObjectId: "tangle-id",
        sessionId: "sess-1",
        reason: "idle",
        intent: "preserve",
      })
    ).resolves.toEqual({ success: true });
    expect(client.stopSandbox).toHaveBeenCalled();

    await expect(
      provider.stopSandbox({
        providerObjectId: "tangle-id",
        sessionId: "sess-1",
        reason: "done",
        intent: "destroy",
      })
    ).resolves.toEqual({ success: true });
    expect(client.deleteSandbox).toHaveBeenCalledWith("tangle-id", undefined);
  });

  it("treats a missing sandbox as already destroyed", async () => {
    const client = mockClient({
      deleteSandbox: vi.fn(async () => {
        throw new TangleNotFoundError("gone");
      }),
    });
    const provider = new TangleSandboxProvider(client, providerConfig);
    await expect(
      provider.stopSandbox({
        providerObjectId: "tangle-id",
        sessionId: "sess-1",
        reason: "done",
        intent: "destroy",
      })
    ).resolves.toEqual({ success: true });
  });

  it("bakes a prebuilt image as a template from the build snapshot", async () => {
    const client = mockClient();
    const provider = new TangleSandboxProvider(client, providerConfig);
    await expect(
      provider.takePrebuiltImageSnapshot({
        providerObjectId: "tangle-id",
        sessionId: "build-1",
        reason: "environment_image_build",
      })
    ).resolves.toEqual({ success: true, imageId: "tmpl-1" });
    expect(client.createTemplate).toHaveBeenCalledWith({
      name: "oi-img-build-1",
      snapshotId: "snap-1",
      sourceSandboxId: "tangle-id",
      description: "environment_image_build",
    });
  });

  it("classifies rate limits as transient", async () => {
    const client = mockClient({
      createSandbox: vi.fn(async () => {
        throw new TangleApiError("slow down", 429);
      }),
    });
    const provider = new TangleSandboxProvider(client, providerConfig);
    await expect(provider.createSandbox(baseCreateConfig)).rejects.toMatchObject({
      errorType: "transient",
    });
  });

  it("starts an image-build sandbox and binds its provider session first", async () => {
    const client = mockClient();
    const provider = new TangleSandboxProvider(client, providerConfig);
    const bind = vi.fn(async () => {});
    await provider.triggerImageBuild({
      buildId: "build-1",
      scopeKind: "environment",
      scopeId: "env-1",
      repositories: [{ repoOwner: "o", repoName: "r", baseBranch: "main" }],
      callbackUrl: "https://cp.test/cb",
      failureCallbackUrl: "https://cp.test/cb/fail",
      callbackToken: "cb-token",
      buildExecutionTimeoutSeconds: 1800,
      providerSessionTimeoutSeconds: 2100,
      onProviderSessionCreated: bind,
      correlation: { request_id: "request-1", trace_id: "trace-1" },
    });
    expect(bind).toHaveBeenCalledWith("tangle-id");
    expect(client.spawnProcess).toHaveBeenCalledWith("tangle-id", TANGLE_ENTRYPOINT_COMMAND, {
      env: { OI_REPO_IMAGE_PROVIDER_SESSION_ID: "tangle-id" },
    });
  });

  it("reports an unknown lifetime when expiresAt is absent", async () => {
    const client = mockClient({
      createSandbox: vi.fn(async () => tangleSandbox({ expiresAt: undefined })),
    });
    const provider = new TangleSandboxProvider(client, providerConfig);
    const result = await provider.createSandbox({ ...baseCreateConfig, codeServerEnabled: false });
    expect(result.lifetime.kind).toBe("unknown");
  });
});
