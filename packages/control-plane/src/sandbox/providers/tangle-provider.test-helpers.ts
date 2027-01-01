import { expect, vi } from "vitest";
import type { TangleProviderConfig } from "./tangle-provider";
import type { TangleRestClient, TangleSandbox } from "../tangle-rest-client";

export const providerConfig: TangleProviderConfig = {
  scmProvider: "github",
  sandboxAccessPasswordSecret: "secret",
  sandboxTimeoutSeconds: 1800,
};

export function tangleSandbox(overrides: Partial<TangleSandbox> = {}): TangleSandbox {
  return {
    id: "tangle-id",
    status: "running",
    createdAt: "2030-01-02T03:04:05.000Z",
    expiresAt: "2030-01-02T05:04:05.000Z",
    ...overrides,
  };
}

export function mockClient(overrides: Partial<TangleRestClient> = {}): TangleRestClient {
  return {
    config: {
      apiUrl: "https://sandbox.tangle.tools",
      apiKey: "secret",
      environment: "universal",
    },
    createSandbox: vi.fn(async () => tangleSandbox()),
    getSandbox: vi.fn(async () => tangleSandbox({ status: "stopped" })),
    stopSandbox: vi.fn(async () => tangleSandbox({ status: "stopped" })),
    resumeSandbox: vi.fn(async () => tangleSandbox()),
    deleteSandbox: vi.fn(async () => {}),
    createSnapshot: vi.fn(async () => ({
      snapshotId: "snap-1",
      createdAt: "2030-01-02T03:04:05.000Z",
      tags: [],
    })),
    createTemplate: vi.fn(async () => "tmpl-1"),
    deleteTemplate: vi.fn(async () => {}),
    spawnProcess: vi.fn(async () => {}),
    createPreviewLink: vi.fn(async (_id: string, port: number) => `https://preview.test/${port}`),
    ...overrides,
  } as unknown as TangleRestClient;
}

export function createEnv(client: TangleRestClient): Record<string, string> {
  const [params] = vi.mocked(client.createSandbox).mock.calls[0];
  expect(params.env).toBeDefined();
  return params.env!;
}

export const baseCreateConfig = {
  sessionId: "sess-1",
  sandboxId: "sandbox-logical",
  repoOwner: "o",
  repoName: "r",
  controlPlaneUrl: "https://cp.test",
  sandboxAuthToken: "tok",
  harness: "opencode" as const,
  provider: "anthropic",
  model: "claude",
  codeServerEnabled: true,
};
