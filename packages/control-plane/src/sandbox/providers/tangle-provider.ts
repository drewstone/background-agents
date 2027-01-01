/**
 * Tangle sandbox provider — calls the Tangle Sandbox REST API directly.
 *
 * The control plane is a Cloudflare Worker, so this follows the E2B and Boat
 * pattern: no SDK, documented HTTP routes only. Sandboxes are created with
 * `agent: false` so Tangle does not start its own coding agent; Open-Inspect
 * starts `sandbox_runtime.entrypoint` itself.
 *
 * Stop keeps the workspace (`POST /v1/sandboxes/{id}/stop`) and resume starts
 * the same sandbox again (`POST /v1/sandboxes/{id}/resume`), so the shared
 * lifecycle manager's persistent-resume path applies. Processes do not survive
 * a stop, so resume starts the entrypoint again.
 *
 * Prebuilt images are personal templates created from a build-sandbox snapshot
 * (`POST /v1/templates`). A prebuilt spawn passes that template id as
 * `templateId`.
 *
 * Documented constraints this provider honors:
 * - Port 8080 belongs to the sandbox, so the default code-server port is 8081.
 * - Only `/home/agent` is saved across stop. The boot command links
 *   `/workspace` into `/home/agent/workspace` when `/workspace` is absent.
 * - `POST /v1/images` is disabled on sandbox.tangle.tools; base images are
 *   operator-supplied through `TANGLE_ENVIRONMENT`.
 */

import {
  supportsConfigurableSandboxTimeout,
  type SandboxSettings,
} from "@open-inspect/shared/types/integrations";
import { createLogger } from "../../logger";
import type { SourceControlProviderName } from "../../source-control";
import {
  buildImageBuildCallbackEnv,
  buildImageBuildEnvVars,
  IMAGE_BUILD_EXECUTION_TIMEOUT_ENV_KEY,
  buildSandboxEnvVars,
  deriveCodeServerPassword,
  deriveVncPassword,
  imageBuildSandboxIdentity,
  REPO_IMAGE_CALLBACK_ENV,
  scmCloneIdentity,
} from "../sandbox-env";
import { SANDBOX_RUNTIME_VERSION } from "../runtime-manifest";
import { resolveSandboxPortPlan, type SandboxPortPlan } from "./port-resolution";
import type { TangleRestClient, TangleSandbox } from "../tangle-rest-client";
import { TangleApiError, TangleConflictError, TangleNotFoundError } from "../tangle-rest-client";
import {
  DEFAULT_SANDBOX_TIMEOUT_SECONDS,
  PrebuiltImageUnavailableError,
  SandboxProviderError,
  signalUntilDeadline,
  createVncAccess,
  type CreateSandboxConfig,
  type CreateSandboxResult,
  type ImageBuildProviderTriggerConfig,
  type ResumeConfig,
  type ResumeResult,
  type SandboxProvider,
  type SandboxProviderCapabilities,
  type SnapshotConfig,
  type SnapshotResult,
  type StopConfig,
  type StopResult,
} from "../provider";

const log = createLogger("tangle-provider");

export const DEFAULT_TANGLE_SANDBOX_TIMEOUT_SECONDS = DEFAULT_SANDBOX_TIMEOUT_SECONDS;

/** Port 8080 belongs to the sandbox; see https://docs.tangle.tools/sandbox/ports-previews */
export const TANGLE_RESERVED_PORTS: ReadonlySet<number> = new Set([8080]);
export const TANGLE_DEFAULT_CODE_SERVER_PORT = 8081;

export const TANGLE_SANDBOX_VERSION = SANDBOX_RUNTIME_VERSION;

const TANGLE_HOME = "/home/agent";
const TANGLE_SUPERVISOR_LOG_PATH = `${TANGLE_HOME}/.openinspect/supervisor.log`;

/**
 * Boot the Open-Inspect runtime. `/workspace` is linked under `/home/agent`
 * when the image did not already provide it, because Tangle saves only that
 * home directory across stop.
 */
export const TANGLE_ENTRYPOINT_COMMAND = [
  `mkdir -p ${TANGLE_HOME}/workspace ${TANGLE_HOME}/.openinspect`,
  `if [ ! -e /workspace ]; then ln -s ${TANGLE_HOME}/workspace /workspace; fi`,
  `if [ -x /opt/openinspect/python/bin/python ]; then PY=/opt/openinspect/python/bin/python; else PY=python3; fi`,
  `nohup "$PY" -m sandbox_runtime.entrypoint >${TANGLE_SUPERVISOR_LOG_PATH} 2>&1 &`,
].join(" && ");

const TANGLE_SANDBOX_ENV: Record<string, string> = {
  HOME: TANGLE_HOME,
  PYTHONPATH: "/app",
  SANDBOX_VERSION: TANGLE_SANDBOX_VERSION,
};

export interface TangleProviderConfig {
  scmProvider: SourceControlProviderName;
  sandboxAccessPasswordSecret: string;
  sandboxTimeoutSeconds: number;
}

type TangleOperation = "create" | "resume" | "stop" | "snapshot" | "delete";

export class TangleSandboxProvider implements SandboxProvider {
  readonly name = "tangle";

  readonly capabilities: SandboxProviderCapabilities = {
    supportsSandboxTimeout: supportsConfigurableSandboxTimeout(this.name),
    supportsSnapshots: false,
    supportsRestore: false,
    supportsPersistentResume: true,
    supportsExplicitStop: true,
  };

  constructor(
    private readonly client: TangleRestClient,
    private readonly providerConfig: TangleProviderConfig
  ) {}

  async createSandbox(config: CreateSandboxConfig): Promise<CreateSandboxResult> {
    let providerObjectId: string | undefined;
    try {
      const portPlan = this.resolvePortPlan(config);
      const extraEnv: Record<string, string> = {};
      if (config.prebuiltImageId) {
        extraEnv.FROM_REPO_IMAGE = "true";
        extraEnv.REPO_IMAGE_SHA = config.prebuiltImageSha ?? "";
      }
      const { envVars, codeServerPassword, vncPassword } = await this.buildRuntimeEnv(
        config,
        extraEnv
      );
      const timeoutSeconds = config.timeoutSeconds ?? this.providerConfig.sandboxTimeoutSeconds;

      let sandbox: TangleSandbox;
      try {
        sandbox = await this.client.createSandbox({
          name: `oi-${config.sandboxId}`.slice(0, 256),
          templateId: config.prebuiltImageId || undefined,
          env: envVars,
          metadata: this.buildMetadata(config),
          maxLifetimeSeconds: timeoutSeconds,
          resources: resourcesFromSettings(config.sandboxSettings),
          idempotencyKey: `${config.sessionId}:${config.sandboxId}`.slice(0, 255),
        });
      } catch (error) {
        if (config.prebuiltImageId && error instanceof TangleNotFoundError) {
          throw new PrebuiltImageUnavailableError("Tangle prebuilt template is unavailable", error);
        }
        throw error;
      }
      providerObjectId = sandbox.id;

      try {
        await this.client.spawnProcess(sandbox.id, TANGLE_ENTRYPOINT_COMMAND);
      } catch (error) {
        await this.cleanupSandbox(sandbox.id, "tangle.cleanup_delete_failed");
        throw error;
      }

      const urls = await this.buildTunnelUrls(sandbox.id, portPlan);
      return {
        sandboxId: config.sandboxId,
        providerObjectId: sandbox.id,
        createdAt: Date.now(),
        lifetime: lifetimeFromSandbox(sandbox),
        codeServerUrl: urls.codeServerUrl,
        codeServerPassword,
        vncAccess: createVncAccess(urls.vncUrl, vncPassword),
        ttydUrl: urls.ttydUrl,
        tunnelUrls: urls.tunnelUrls,
      };
    } catch (error) {
      if (providerObjectId) {
        await this.cleanupSandbox(providerObjectId, "tangle.create_cleanup_failed");
      }
      throw this.classifyError("Failed to create Tangle sandbox", error, "create");
    }
  }

  async resumeSandbox(config: ResumeConfig): Promise<ResumeResult> {
    try {
      let sandbox: TangleSandbox;
      try {
        sandbox = await this.client.getSandbox(config.providerObjectId);
      } catch (error) {
        if (error instanceof TangleNotFoundError) {
          return {
            success: false,
            error: "Sandbox no longer exists in Tangle",
            shouldSpawnFresh: true,
          };
        }
        throw error;
      }

      if (sandbox.status === "stopped") {
        try {
          sandbox = await this.client.resumeSandbox(config.providerObjectId);
        } catch (error) {
          if (error instanceof TangleNotFoundError) {
            return {
              success: false,
              error: "Sandbox no longer exists in Tangle",
              shouldSpawnFresh: true,
            };
          }
          if (error instanceof TangleConflictError && error.code === "RESUME_ENV_REQUIRED") {
            // TODO: ResumeConfig does not carry the create-time env, and Tangle
            // can withhold those values after cold reclaim. Until the lifecycle
            // manager can resupply them, spawn a fresh sandbox.
            return {
              success: false,
              error: "Tangle resume requires environment values this control plane cannot resupply",
              shouldSpawnFresh: true,
            };
          }
          throw error;
        }
      } else if (sandbox.status !== "running") {
        return {
          success: false,
          error: `Sandbox in non-resumable state: ${sandbox.status}`,
          shouldSpawnFresh: true,
        };
      }

      await this.client.spawnProcess(sandbox.id, TANGLE_ENTRYPOINT_COMMAND);

      const portPlan = this.resolvePortPlan(config);
      const codeServerPassword = config.codeServerEnabled
        ? await deriveCodeServerPassword(
            config.sandboxId,
            this.providerConfig.sandboxAccessPasswordSecret
          )
        : undefined;
      const vncPassword = config.vncEnabled
        ? await deriveVncPassword(config.sandboxId, this.providerConfig.sandboxAccessPasswordSecret)
        : undefined;
      const urls = await this.buildTunnelUrls(sandbox.id, portPlan);

      return {
        success: true,
        providerObjectId: sandbox.id,
        lifetime: lifetimeFromSandbox(sandbox),
        codeServerUrl: urls.codeServerUrl,
        codeServerPassword,
        vncAccess: createVncAccess(urls.vncUrl, vncPassword),
        ttydUrl: urls.ttydUrl,
        tunnelUrls: urls.tunnelUrls,
      };
    } catch (error) {
      throw this.classifyError("Failed to resume Tangle sandbox", error, "resume");
    }
  }

  async stopSandbox(config: StopConfig): Promise<StopResult> {
    const signal = signalUntilDeadline(config.deadlineAtMs, config.signal);
    const terminal = config.intent === "destroy";
    try {
      try {
        if (terminal) {
          await this.client.deleteSandbox(config.providerObjectId, signal);
        } else {
          const stopped = await this.client.stopSandbox(config.providerObjectId, signal);
          if (config.intent === "preserve" && stopped.status !== "stopped") {
            return { success: false, error: `Sandbox state was ${stopped.status} after stop` };
          }
        }
      } catch (error) {
        if (error instanceof TangleNotFoundError) {
          if (config.intent === "preserve") {
            return {
              success: false,
              error: "Sandbox disappeared before graceful shutdown was verified",
            };
          }
          return { success: true };
        }
        throw error;
      }
      return { success: true };
    } catch (error) {
      throw this.classifyError(
        `Failed to ${terminal ? "delete" : "stop"} Tangle sandbox`,
        error,
        "stop"
      );
    }
  }

  async triggerImageBuild(config: ImageBuildProviderTriggerConfig): Promise<void> {
    const identity = imageBuildSandboxIdentity(config, Date.now());
    let sandboxId: string | undefined;
    try {
      const envVars = buildImageBuildEnvVars({
        sandboxId: identity.sandboxId,
        repositories: config.repositories,
        scmIdentity: scmCloneIdentity(this.providerConfig.scmProvider),
        cloneToken: config.cloneToken,
        baseEnvVars: config.userEnvVars,
      });
      Object.assign(
        envVars,
        { [IMAGE_BUILD_EXECUTION_TIMEOUT_ENV_KEY]: String(config.buildExecutionTimeoutSeconds) },
        buildImageBuildCallbackEnv({
          buildId: config.buildId,
          callbackUrl: config.callbackUrl,
          failureCallbackUrl: config.failureCallbackUrl,
          token: config.callbackToken,
        }),
        TANGLE_SANDBOX_ENV
      );

      const sandbox = await this.client.createSandbox({
        name: identity.sandboxId.slice(0, 256),
        env: envVars,
        metadata: identity.labels,
        maxLifetimeSeconds: config.providerSessionTimeoutSeconds,
        idempotencyKey: `build:${config.buildId}`.slice(0, 255),
      });
      sandboxId = sandbox.id;
      await config.onProviderSessionCreated(sandbox.id);
      await this.client.spawnProcess(sandbox.id, TANGLE_ENTRYPOINT_COMMAND, {
        env: { [REPO_IMAGE_CALLBACK_ENV.providerSessionId]: sandbox.id },
      });
      log.info("tangle.image_build_triggered", {
        build_id: config.buildId,
        sandbox_id: sandbox.id,
        request_id: config.correlation.request_id,
        trace_id: config.correlation.trace_id,
      });
    } catch (error) {
      if (sandboxId) {
        await this.cleanupSandbox(sandboxId, "tangle.build_cleanup_delete_failed");
      }
      if (error instanceof SandboxProviderError) throw error;
      throw this.classifyError("Failed to trigger Tangle image build", error, "create");
    }
  }

  /**
   * Snapshot the build sandbox and save a personal template. The template id
   * is the prebuilt image id used at the next create.
   *
   * TODO: docs say a template keeps `sourceSandboxId`. This provider deletes
   * the build sandbox after the template exists. If Tangle later requires the
   * source sandbox to remain, keep it until the template is deleted.
   */
  async takePrebuiltImageSnapshot(config: SnapshotConfig): Promise<SnapshotResult> {
    try {
      const snapshot = await this.client.createSnapshot(config.providerObjectId, config.signal);
      const templateId = await this.client.createTemplate({
        name: `oi-img-${config.sessionId}`.slice(0, 256),
        snapshotId: snapshot.snapshotId,
        sourceSandboxId: config.providerObjectId,
        description: config.reason,
      });
      return { success: true, imageId: templateId };
    } catch (error) {
      throw this.classifyError("Failed to bake Tangle image template", error, "snapshot");
    }
  }

  async deleteSandbox(providerObjectId: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.client.deleteSandbox(providerObjectId, signal);
    } catch (error) {
      if (error instanceof TangleNotFoundError) return;
      throw this.classifyError("Failed to delete Tangle sandbox", error, "delete");
    }
  }

  async deleteProviderImage(providerImageId: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.client.deleteTemplate(providerImageId, signal);
    } catch (error) {
      if (error instanceof TangleNotFoundError) return;
      throw this.classifyError("Failed to delete Tangle template", error, "delete");
    }
  }

  private resolvePortPlan(config: {
    codeServerEnabled?: boolean;
    vncEnabled?: boolean;
    sandboxSettings?: SandboxSettings;
  }): SandboxPortPlan {
    const settings = config.sandboxSettings;
    const codeServerPort =
      settings?.codeServerPort ??
      (config.codeServerEnabled === true ? TANGLE_DEFAULT_CODE_SERVER_PORT : undefined);
    const plan = resolveSandboxPortPlan(
      {
        codeServer: config.codeServerEnabled === true,
        terminal: settings?.terminalEnabled === true,
        vnc: config.vncEnabled === true,
      },
      codeServerPort === undefined ? settings : { ...settings, codeServerPort }
    );
    const reserved = plan.allExposedPorts.filter((port) => TANGLE_RESERVED_PORTS.has(port));
    if (reserved.length > 0) {
      throw new SandboxProviderError(
        `Sandbox port(s) ${reserved.join(", ")} are reserved by Tangle (8080)`,
        "permanent"
      );
    }
    return plan;
  }

  private async buildRuntimeEnv(
    config: CreateSandboxConfig,
    extraEnv: Record<string, string>
  ): Promise<{
    envVars: Record<string, string>;
    codeServerPassword?: string;
    vncPassword?: string;
  }> {
    const portPlan = this.resolvePortPlan(config);
    const codeServerPassword = config.codeServerEnabled
      ? await deriveCodeServerPassword(
          config.sandboxId,
          this.providerConfig.sandboxAccessPasswordSecret
        )
      : undefined;
    const vncPassword = config.vncEnabled
      ? await deriveVncPassword(config.sandboxId, this.providerConfig.sandboxAccessPasswordSecret)
      : undefined;
    const timeoutSeconds = config.timeoutSeconds ?? this.providerConfig.sandboxTimeoutSeconds;
    const envVars = buildSandboxEnvVars(
      { ...config, timeoutSeconds },
      {
        scmIdentity: scmCloneIdentity(this.providerConfig.scmProvider),
        codeServerPassword,
        vncPassword,
        portPlan,
      }
    );
    Object.assign(envVars, extraEnv, TANGLE_SANDBOX_ENV);
    return { envVars, codeServerPassword, vncPassword };
  }

  private async buildTunnelUrls(sandboxId: string, portPlan: SandboxPortPlan) {
    const urlFor = async (port: number | undefined) =>
      port === undefined ? undefined : this.client.createPreviewLink(sandboxId, port);

    const extra = await Promise.all(
      portPlan.extraTunnelPorts.map(async (port) => [String(port), await urlFor(port)] as const)
    );
    return {
      codeServerUrl: await urlFor(portPlan.codeServerPort),
      vncUrl: await urlFor(portPlan.vncPort),
      ttydUrl: await urlFor(portPlan.terminalPort),
      tunnelUrls:
        extra.length > 0
          ? Object.fromEntries(extra.filter((entry): entry is [string, string] => !!entry[1]))
          : undefined,
    };
  }

  private buildMetadata(config: CreateSandboxConfig): Record<string, string> {
    const metadata: Record<string, string> = {
      openinspect_framework: "open-inspect",
      openinspect_session_id: config.sessionId,
      openinspect_expected_sandbox_id: config.sandboxId,
    };
    if (config.repoOwner && config.repoName) {
      metadata.openinspect_repo = `${config.repoOwner}/${config.repoName}`;
    }
    return metadata;
  }

  private async cleanupSandbox(sandboxId: string, event: string): Promise<void> {
    try {
      await this.client.deleteSandbox(sandboxId);
    } catch (error) {
      if (error instanceof TangleNotFoundError) return;
      log.warn(event, {
        sandbox_id: sandboxId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private classifyError(
    message: string,
    error: unknown,
    operation: TangleOperation
  ): SandboxProviderError {
    if (error instanceof SandboxProviderError) return error;
    if (error instanceof TangleApiError) {
      if (error.status === 429) {
        return new SandboxProviderError(
          `${message} (rate-limited during ${operation})`,
          "transient",
          error
        );
      }
      return SandboxProviderError.fromFetchError(
        `${message}: ${error.message}`,
        error,
        error.status
      );
    }
    return SandboxProviderError.fromFetchError(message, error);
  }
}

export function createTangleProvider(
  client: TangleRestClient,
  providerConfig: TangleProviderConfig
): TangleSandboxProvider {
  return new TangleSandboxProvider(client, providerConfig);
}

function resourcesFromSettings(
  settings: SandboxSettings | undefined
): { cpuCores?: number; memoryMB?: number } | undefined {
  if (!settings) return undefined;
  const resources: { cpuCores?: number; memoryMB?: number } = {};
  if (settings.cpuCores != null) resources.cpuCores = settings.cpuCores;
  if (settings.memoryMib != null) resources.memoryMB = settings.memoryMib;
  return resources.cpuCores === undefined && resources.memoryMB === undefined
    ? undefined
    : resources;
}

function lifetimeFromSandbox(sandbox: TangleSandbox) {
  const observedAtMs = Date.now();
  const expiresAtMs = sandbox.expiresAt ? Date.parse(sandbox.expiresAt) : Number.NaN;
  return Number.isFinite(expiresAtMs)
    ? ({ kind: "finite", expiresAtMs, observedAtMs, source: "provider" } as const)
    : ({
        kind: "unknown",
        observedAtMs,
        reason: "Tangle sandbox omitted a valid expiresAt",
      } as const);
}
