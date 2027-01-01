import { describe, expect, it, vi } from "vitest";
import { TangleImageBuildAdapter } from "./tangle-adapter";
import type { TangleSandboxProvider } from "../sandbox/providers/tangle-provider";

function provider(overrides: Partial<TangleSandboxProvider> = {}): TangleSandboxProvider {
  return {
    triggerImageBuild: vi.fn(async () => {}),
    takePrebuiltImageSnapshot: vi.fn(async () => ({ success: true, imageId: "tmpl-1" })),
    deleteSandbox: vi.fn(async () => {}),
    deleteProviderImage: vi.fn(async () => {}),
    ...overrides,
  } as unknown as TangleSandboxProvider;
}

describe("TangleImageBuildAdapter", () => {
  it("finalizes a build by baking a template", async () => {
    const tangle = provider();
    const adapter = new TangleImageBuildAdapter(tangle);
    await expect(
      adapter.finalizeSuccessfulBuild({
        buildId: "build-1",
        providerSessionId: "sbx-1",
        correlation: { request_id: "r", trace_id: "t" },
        operation: null,
        reserveOperation: async () => true,
      })
    ).resolves.toEqual({ providerImageId: "tmpl-1", providerSessionId: "sbx-1" });
  });

  it("deletes the build sandbox after a completed build", async () => {
    const tangle = provider();
    const adapter = new TangleImageBuildAdapter(tangle);
    await adapter.cleanupCompletedBuild({
      buildId: "build-1",
      providerSessionId: "sbx-1",
      correlation: { request_id: "r", trace_id: "t" },
    });
    expect(tangle.deleteSandbox).toHaveBeenCalledWith("sbx-1", undefined);
  });
});
