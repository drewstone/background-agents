/**
 * Direct REST client for the Tangle Sandbox API.
 *
 * Wire-level details verified against:
 * - https://docs.tangle.tools/sandbox/api-reference
 * - https://docs.tangle.tools/sandbox/api-reference/sandboxes
 * - https://docs.tangle.tools/sandbox/api-reference/runtime
 * - https://docs.tangle.tools/sandbox/api-reference/resources
 * - https://docs.tangle.tools/sandbox-openapi.json
 */

import { createLogger } from "../logger";
import { scrubEnvValues } from "./scrub-env-values";
import { z } from "zod";

const log = createLogger("tangle-rest-client");

export const DEFAULT_TANGLE_API_URL = "https://sandbox.tangle.tools";

export interface TangleRestConfig {
  apiUrl: string;
  apiKey: string;
  /** Catalog environment, `template:<id>`, or a container image reference. */
  environment: string;
  runtime?: "docker" | "firecracker";
}

const TIMEOUT_CREATE_MS = 90_000;
const TIMEOUT_GET_MS = 15_000;
const TIMEOUT_STOP_MS = 60_000;
const TIMEOUT_RESUME_MS = 60_000;
const TIMEOUT_DELETE_MS = 30_000;
const TIMEOUT_SNAPSHOT_MS = 180_000;
const TIMEOUT_SPAWN_MS = 30_000;
const TIMEOUT_PREVIEW_MS = 15_000;
const TIMEOUT_TEMPLATE_MS = 30_000;
const WAIT_POLL_MS = 1_000;

const tangleStatusSchema = z.enum([
  "pending",
  "provisioning",
  "running",
  "stopped",
  "failed",
  "expired",
  "deleted",
]);

export type TangleSandboxStatus = z.infer<typeof tangleStatusSchema>;

const tangleSandboxSchema = z.object({
  id: z.string(),
  status: tangleStatusSchema,
  createdAt: z.string(),
  expiresAt: z.string().optional(),
  error: z.string().optional(),
  name: z.string().optional(),
});

export type TangleSandbox = z.infer<typeof tangleSandboxSchema>;

const tangleErrorBodySchema = z.object({
  code: z.string().optional(),
  message: z.string().optional(),
  error: z.string().optional(),
});

export type TangleErrorBody = z.infer<typeof tangleErrorBodySchema>;

const tangleSnapshotSchema = z.object({
  snapshotId: z.string(),
  createdAt: z.string(),
  tags: z.array(z.string()).default([]),
});

export type TangleSnapshot = z.infer<typeof tangleSnapshotSchema>;

const tangleTemplateCreatedSchema = z.object({
  template: z.object({
    id: z.string(),
    name: z.string(),
    snapshotId: z.string(),
    sourceSandboxId: z.string().nullable(),
  }),
});

const tangleSpawnSchema = z.object({
  success: z.boolean().optional(),
  data: z
    .object({
      pid: z.number().optional(),
    })
    .optional(),
});

const tanglePreviewSchema = z.object({
  previewLink: z.object({
    url: z.string(),
    previewId: z.string().optional(),
  }),
});

export interface TangleCreateSandboxParams {
  name?: string;
  environment?: string;
  templateId?: string;
  env?: Record<string, string>;
  metadata?: Record<string, string>;
  maxLifetimeSeconds?: number;
  resources?: { cpuCores?: number; memoryMB?: number };
  idempotencyKey: string;
}

export class TangleNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TangleNotFoundError";
  }
}

export class TangleConflictError extends Error {
  readonly code?: string;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "TangleConflictError";
    this.code = code;
  }
}

export class TangleApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body?: TangleErrorBody | string
  ) {
    super(message);
    this.name = "TangleApiError";
  }

  get code(): string | undefined {
    return typeof this.body === "object" ? this.body?.code : undefined;
  }
}

export class TangleRestClient {
  private readonly baseUrl: string;

  constructor(public readonly config: TangleRestConfig) {
    if (!config.apiUrl) throw new Error("TangleRestClient requires apiUrl");
    if (!config.apiKey) throw new Error("TangleRestClient requires apiKey");
    if (!config.environment) throw new Error("TangleRestClient requires environment");
    this.baseUrl = config.apiUrl.replace(/\/+$/, "");
  }

  async createSandbox(params: TangleCreateSandboxParams): Promise<TangleSandbox> {
    const startMs = Date.now();
    const body: Record<string, unknown> = {
      agent: false,
      name: params.name,
      env: params.env,
      metadata: params.metadata,
      maxLifetimeSeconds: params.maxLifetimeSeconds,
      resources: params.resources,
      idempotencyKey: params.idempotencyKey,
    };
    if (params.templateId) {
      body.templateId = params.templateId;
    } else {
      body.environment = params.environment ?? this.config.environment;
    }
    if (this.config.runtime) body.runtime = this.config.runtime;

    try {
      const created = await this.requestJson(
        "POST",
        "/v1/sandboxes",
        TIMEOUT_CREATE_MS,
        tangleSandboxSchema,
        {
          body,
          headers: { "Idempotency-Key": params.idempotencyKey },
          okStatuses: [200, 201],
        }
      );
      return await this.waitUntilRunning(created, TIMEOUT_CREATE_MS);
    } catch (error) {
      if (error instanceof TangleApiError && params.env) {
        throw scrubbedApiError(error, params.env);
      }
      throw error;
    } finally {
      log.info("tangle.create_sandbox", { duration_ms: Date.now() - startMs });
    }
  }

  async getSandbox(id: string, signal?: AbortSignal): Promise<TangleSandbox> {
    return this.requestJson(
      "GET",
      `/v1/sandboxes/${encodeURIComponent(id)}`,
      TIMEOUT_GET_MS,
      tangleSandboxSchema,
      { signal }
    );
  }

  async stopSandbox(id: string, signal?: AbortSignal): Promise<TangleSandbox> {
    return this.requestJson(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(id)}/stop`,
      TIMEOUT_STOP_MS,
      tangleSandboxSchema,
      { signal }
    );
  }

  async resumeSandbox(
    id: string,
    env?: Record<string, string>,
    signal?: AbortSignal
  ): Promise<TangleSandbox> {
    const resumed = await this.requestJson(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(id)}/resume`,
      TIMEOUT_RESUME_MS,
      tangleSandboxSchema,
      { body: env ? { env } : {}, signal }
    );
    return this.waitUntilRunning(resumed, TIMEOUT_RESUME_MS, signal);
  }

  async deleteSandbox(id: string, signal?: AbortSignal): Promise<void> {
    await this.requestVoid("DELETE", `/v1/sandboxes/${encodeURIComponent(id)}`, TIMEOUT_DELETE_MS, {
      signal,
      okStatuses: [200, 202, 404],
    });
  }

  async createSnapshot(id: string, signal?: AbortSignal): Promise<TangleSnapshot> {
    return this.requestJson(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(id)}/snapshots`,
      TIMEOUT_SNAPSHOT_MS,
      tangleSnapshotSchema,
      { body: {}, signal }
    );
  }

  async createTemplate(params: {
    name: string;
    snapshotId: string;
    sourceSandboxId: string;
    description?: string;
  }): Promise<string> {
    const created = await this.requestJson(
      "POST",
      "/v1/templates",
      TIMEOUT_TEMPLATE_MS,
      tangleTemplateCreatedSchema,
      { body: params, okStatuses: [200, 201] }
    );
    return created.template.id;
  }

  async deleteTemplate(templateId: string, signal?: AbortSignal): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/templates/${encodeURIComponent(templateId)}`,
      TIMEOUT_TEMPLATE_MS,
      { signal, okStatuses: [200, 404] }
    );
  }

  /**
   * Start a detached process. `executable` is one program; shell commands use
   * `bash` with `-lc`. Create-time `env` is inherited when `inheritEnv` is true.
   */
  async spawnProcess(
    id: string,
    command: string,
    options?: { env?: Record<string, string>; signal?: AbortSignal }
  ): Promise<void> {
    await this.requestJson(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(id)}/runtime/process/spawn`,
      TIMEOUT_SPAWN_MS,
      tangleSpawnSchema,
      {
        body: {
          executable: "bash",
          args: ["-lc", command],
          blocking: false,
          inheritEnv: true,
          ...(options?.env ? { env: options.env } : {}),
        },
        signal: options?.signal,
        okStatuses: [200, 201],
      }
    );
  }

  async createPreviewLink(id: string, port: number): Promise<string> {
    const created = await this.requestJson(
      "POST",
      `/v1/sandboxes/${encodeURIComponent(id)}/runtime/preview-links`,
      TIMEOUT_PREVIEW_MS,
      tanglePreviewSchema,
      { body: { port }, okStatuses: [200, 201] }
    );
    return created.previewLink.url;
  }

  private async waitUntilRunning(
    sandbox: TangleSandbox,
    timeoutMs: number,
    signal?: AbortSignal
  ): Promise<TangleSandbox> {
    if (sandbox.status === "running") return sandbox;
    if (
      sandbox.status === "failed" ||
      sandbox.status === "expired" ||
      sandbox.status === "deleted"
    ) {
      throw new TangleApiError(
        sandbox.error || `Tangle sandbox ${sandbox.id} entered ${sandbox.status}`,
        500,
        sandbox.error
      );
    }

    const deadline = Date.now() + timeoutMs;
    let current = sandbox;
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw new TangleApiError("Tangle wait aborted", 499);
      }
      await sleep(WAIT_POLL_MS, signal);
      current = await this.getSandbox(current.id, signal);
      if (current.status === "running") return current;
      if (
        current.status === "failed" ||
        current.status === "expired" ||
        current.status === "deleted" ||
        current.status === "stopped"
      ) {
        throw new TangleApiError(
          current.error || `Tangle sandbox ${current.id} entered ${current.status}`,
          500,
          current.error
        );
      }
    }
    throw new TangleApiError(
      `Tangle sandbox ${sandbox.id} did not reach running within ${timeoutMs}ms`,
      504
    );
  }

  private getHeaders(extra?: Record<string, string>): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.config.apiKey}`,
      ...extra,
    };
  }

  private async requestJson<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    timeoutMs: number,
    schema: z.ZodType<T>,
    options?: {
      body?: unknown;
      signal?: AbortSignal;
      headers?: Record<string, string>;
      okStatuses?: number[];
    }
  ): Promise<T> {
    return this.send(method, path, timeoutMs, options, async (response) => {
      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("application/json")) {
        throw new TangleApiError(
          "Invalid Tangle API response",
          response.status,
          "invalid_response"
        );
      }
      const parsed = schema.safeParse(await response.json());
      if (!parsed.success) {
        throw new TangleApiError(
          "Invalid Tangle API response",
          response.status,
          "invalid_response"
        );
      }
      return parsed.data;
    });
  }

  private async requestVoid(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    timeoutMs: number,
    options?: { signal?: AbortSignal; okStatuses?: number[] }
  ): Promise<void> {
    await this.send(method, path, timeoutMs, options, async () => undefined);
  }

  private async send<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    timeoutMs: number,
    options:
      | {
          body?: unknown;
          signal?: AbortSignal;
          headers?: Record<string, string>;
          okStatuses?: number[];
        }
      | undefined,
    read: (response: Response) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const signal = options?.signal
      ? AbortSignal.any([controller.signal, options.signal])
      : controller.signal;
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: this.getHeaders(options?.headers),
        body: options?.body === undefined ? undefined : JSON.stringify(options.body),
        signal,
      });
      const okStatuses = options?.okStatuses ?? [200];
      if (!okStatuses.includes(response.status)) {
        throw await apiErrorFromResponse(response);
      }
      return await read(response);
    } catch (error) {
      if (error instanceof TangleApiError || error instanceof TangleNotFoundError) throw error;
      if (error instanceof TangleConflictError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new TangleApiError(`Tangle request timeout after ${timeoutMs}ms`, 504);
      }
      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

export function createTangleRestClient(config: TangleRestConfig): TangleRestClient {
  return new TangleRestClient(config);
}

async function apiErrorFromResponse(response: Response): Promise<Error> {
  const text = await response.text();
  let body: TangleErrorBody | string = text;
  try {
    const parsed = tangleErrorBodySchema.safeParse(JSON.parse(text));
    if (parsed.success) body = parsed.data;
  } catch {
    // Keep the raw text when the error body is not JSON.
  }
  const message =
    (typeof body === "object" && (body.message || body.error || body.code)) ||
    text ||
    `Tangle API request failed (${response.status})`;
  if (response.status === 404) return new TangleNotFoundError(message);
  if (response.status === 409) {
    return new TangleConflictError(message, typeof body === "object" ? body.code : undefined);
  }
  return new TangleApiError(message, response.status, body);
}

function scrubbedApiError(error: TangleApiError, envVars: Record<string, string>): TangleApiError {
  const scrub = (text: string) => scrubEnvValues(text, envVars);
  const body =
    typeof error.body === "string"
      ? scrub(error.body)
      : error.body && {
          ...error.body,
          ...(error.body.message === undefined ? {} : { message: scrub(error.body.message) }),
          ...(error.body.error === undefined ? {} : { error: scrub(error.body.error) }),
        };
  return new TangleApiError(scrub(error.message), error.status, body);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(new TangleApiError("Tangle wait aborted", 499));
      },
      { once: true }
    );
  });
}
