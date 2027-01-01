import type { TangleSandboxProvider } from "../sandbox/providers/tangle-provider";
import type { ImageBuildProviderImageRef } from "./model";
import type {
  CompletedImageBuildInput,
  DeleteImageInput,
  FailedImageBuildInput,
  FinalizeImageBuildInput,
  ImageBuildAdapter,
  ImageBuildPlan,
  ImageBuildStartCallbacks,
} from "./types";
import { resolveImageBuildProviderSessionTimeoutSeconds } from "./timeouts";

const MS_PER_SECOND = 1000;

/**
 * Tangle adapter for provider-session image builds.
 *
 * Builds run in a temporary Tangle sandbox. On success, the adapter snapshots
 * that sandbox and saves a personal template; teardown deletes the build
 * sandbox. Stop only keeps the workspace, so cleanup deletes rather than stops.
 */
export class TangleImageBuildAdapter implements ImageBuildAdapter {
  constructor(private readonly provider: TangleSandboxProvider) {}

  async startBuild(plan: ImageBuildPlan, callbacks: ImageBuildStartCallbacks): Promise<void> {
    await this.provider.triggerImageBuild({
      scopeKind: plan.scope.kind,
      scopeId: plan.scope.id,
      repositories: plan.repositories,
      buildId: plan.buildId,
      callbackUrl: plan.callbackUrl,
      failureCallbackUrl: plan.failureCallbackUrl,
      callbackToken: plan.callbackToken,
      userEnvVars: plan.userEnvVars,
      cloneToken: plan.cloneAuth.type === "credential_helper" ? plan.cloneAuth.token : undefined,
      buildExecutionTimeoutSeconds: Math.ceil(plan.buildTimeoutMs / MS_PER_SECOND),
      providerSessionTimeoutSeconds: resolveImageBuildProviderSessionTimeoutSeconds(
        plan.buildTimeoutMs
      ),
      onProviderSessionCreated: callbacks.bindProviderSession,
      correlation: plan.correlation,
    });
  }

  async finalizeSuccessfulBuild(
    input: FinalizeImageBuildInput
  ): Promise<ImageBuildProviderImageRef> {
    const snapshot = await this.provider.takePrebuiltImageSnapshot({
      providerObjectId: input.providerSessionId,
      sessionId: input.buildId,
      reason: "environment_image_build",
      correlation: {
        ...input.correlation,
        sandbox_id: input.providerSessionId,
      },
      signal: input.signal,
    });

    if (!snapshot.success || !snapshot.imageId) {
      throw new Error(snapshot.error || "Tangle snapshot did not return a template id");
    }

    return {
      providerImageId: snapshot.imageId,
      providerSessionId: input.providerSessionId,
    };
  }

  async cleanupCompletedBuild(input: CompletedImageBuildInput): Promise<void> {
    await this.provider.deleteSandbox(input.providerSessionId, input.signal);
  }

  async cleanupFailedBuild(input: FailedImageBuildInput): Promise<void> {
    await this.provider.deleteSandbox(input.providerSessionId, input.signal);
  }

  async deleteImage(input: DeleteImageInput): Promise<void> {
    await this.provider.deleteProviderImage(input.image.providerImageId, input.signal);
  }
}
