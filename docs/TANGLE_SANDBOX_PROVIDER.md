# Tangle Sandbox Provider

Open-Inspect can use [Tangle Sandbox](https://tangle.tools) as the data-plane provider for coding
sessions. The control plane talks directly to the Tangle Sandbox REST API from Cloudflare Workers or
the Node host. There is no separate shim service.

This project keeps sandbox providers in tree, behind `SandboxProvider`. Community providers are not
loaded as separate packages.

## When to Use It

Use `SANDBOX_PROVIDER=tangle` when sessions should run in Tangle sandboxes. Idle sessions are
stopped, which keeps the workspace, and the next prompt resumes the same sandbox.

## Required Configuration

```bash
SANDBOX_PROVIDER=tangle
TANGLE_API_KEY=sk-tan-...
TANGLE_ENVIRONMENT=universal
# Optional
# TANGLE_API_URL=https://sandbox.tangle.tools
# TANGLE_RUNTIME=docker
# TANGLE_SANDBOX_TIMEOUT_SECONDS=7200
```

Create the API key at [id.tangle.tools/app/keys](https://id.tangle.tools/app/keys). The REST API is
documented at
[docs.tangle.tools/sandbox/api-reference](https://docs.tangle.tools/sandbox/api-reference). The
TypeScript SDK is `@tangle-network/sandbox`; this provider uses the HTTP API directly so it can run
on Cloudflare Workers.

`TANGLE_ENVIRONMENT` is a catalog environment (`universal`), a personal template (`template:<id>`),
or a container image reference. The default `universal` image has Python and Node, but it does not
contain the Open-Inspect sandbox runtime. Point this setting at an image or template that already
has that runtime, OpenCode, and the other tools the runtime expects under `/app` and
`/opt/openinspect`.

Terraform accepts `sandbox_provider = "tangle"`. It does not yet build a Tangle base image.
`POST /v1/images` is documented as disabled, and publishing an image from a sandbox requires an
image builder that `sandbox.tangle.tools` does not provide.

## Lifecycle

1. Create: `POST /v1/sandboxes` with `agent: false`, the session env, and `maxLifetimeSeconds`.
2. If the create returns `provisioning`, poll `GET /v1/sandboxes/{id}` until `running`.
3. Start the runtime with `POST /v1/sandboxes/{id}/runtime/process/spawn`.
4. Open preview links with `POST /v1/sandboxes/{id}/runtime/preview-links`.
5. Idle stop: `POST /v1/sandboxes/{id}/stop`.
6. Resume: `POST /v1/sandboxes/{id}/resume`, then start the runtime again.
7. Destroy: `DELETE /v1/sandboxes/{id}`.

Prebuilt images snapshot the build sandbox (`POST /v1/sandboxes/{id}/snapshots`) and save a personal
template (`POST /v1/templates`). Later sessions pass that template id as `templateId`.

## Constraints

- Port 8080 belongs to the sandbox. The provider uses 8081 as the default code-server port and
  refuses an explicit 8080.
- Tangle saves `/home/agent` across stop. If `/workspace` is missing, the boot command links it to
  `/home/agent/workspace`.
- CPU and memory settings map to `resources.cpuCores` and `resources.memoryMB`.
- The sandbox timeout setting maps to `maxLifetimeSeconds`.

## Gaps

- TODO: no Terraform or `sandbox-images` target builds a Tangle base image. The operator must supply
  `TANGLE_ENVIRONMENT`.
- TODO: `ResumeConfig` does not carry create-time env. If Tangle answers `RESUME_ENV_REQUIRED` after
  cold reclaim, the provider asks the lifecycle manager to spawn a fresh sandbox.
- TODO: template deletion does not also delete the source snapshot. Snapshot retention after
  template delete is not specified on the template delete route.
- TODO: docs say a template records `sourceSandboxId`. This provider deletes the build sandbox after
  the template is created. If Tangle later requires that sandbox to remain, keep it until the
  template is deleted.

## Example

```ts
import { createTangleRestClient } from "../packages/control-plane/src/sandbox/tangle-rest-client";
import { createTangleProvider } from "../packages/control-plane/src/sandbox/providers/tangle-provider";

const client = createTangleRestClient({
  apiUrl: "https://sandbox.tangle.tools",
  apiKey: process.env.TANGLE_API_KEY!,
  environment: process.env.TANGLE_ENVIRONMENT!,
});

const provider = createTangleProvider(client, {
  scmProvider: "github",
  sandboxAccessPasswordSecret: process.env.TANGLE_API_KEY!,
  sandboxTimeoutSeconds: 7200,
});
```

Unit tests mock the HTTP API. There is no live smoke test in CI.
