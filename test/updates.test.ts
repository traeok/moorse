import { afterAll, describe, expect, test } from "bun:test";
import { readAgentState } from "../src/server/agent-state";
import { createApp } from "../src/server/app";
import { parseConfig, readEnv } from "../src/server/config";
import type { ContainerUpdateTarget } from "../src/server/containers";
import type {
  DockerClient,
  DockerImageInspect,
  DockerInspect,
  DockerListEntry,
} from "../src/server/docker";
import { Hub } from "../src/server/hub";
import {
  buildRecreateSpec,
  ContainerUpdateManager,
  extractRepoDigests,
  fetchRegistryDigest,
  parseImageRef,
  parseWwwAuthenticate,
  RegistryError,
} from "../src/server/updates";
import type { ContainerUpdatePhase, ContainerUpdateResult, DashState } from "../src/shared/types";

describe("parseImageRef", () => {
  test("normalizes Docker Hub official and user images", () => {
    expect(parseImageRef("nginx")).toEqual({
      raw: "nginx",
      registry: "registry-1.docker.io",
      repository: "library/nginx",
      tag: "latest",
      digest: null,
      pullImage: "nginx",
      key: "registry-1.docker.io/library/nginx:latest",
    });

    expect(parseImageRef("jellyfin/jellyfin:10.11")).toEqual({
      raw: "jellyfin/jellyfin:10.11",
      registry: "registry-1.docker.io",
      repository: "jellyfin/jellyfin",
      tag: "10.11",
      digest: null,
      pullImage: "jellyfin/jellyfin",
      key: "registry-1.docker.io/jellyfin/jellyfin:10.11",
    });

    expect(parseImageRef("docker.io/library/redis:7-alpine")).toMatchObject({
      registry: "registry-1.docker.io",
      repository: "library/redis",
      tag: "7-alpine",
      pullImage: "redis",
    });
  });

  test("preserves third-party registries and custom ports", () => {
    expect(parseImageRef("ghcr.io/immich-app/immich-server:v2.3")).toMatchObject({
      registry: "ghcr.io",
      repository: "immich-app/immich-server",
      tag: "v2.3",
      pullImage: "ghcr.io/immich-app/immich-server",
    });

    expect(parseImageRef("localhost:5000/my-app:dev")).toMatchObject({
      registry: "localhost:5000",
      repository: "my-app",
      tag: "dev",
      pullImage: "localhost:5000/my-app",
    });

    expect(parseImageRef("registry.internal:5000/team/api")).toMatchObject({
      registry: "registry.internal:5000",
      repository: "team/api",
      tag: "latest",
      pullImage: "registry.internal:5000/team/api",
    });
  });

  test("recognizes digest-pinned images and rejects raw image IDs", () => {
    expect(parseImageRef("nginx@sha256:abcdef123456")).toMatchObject({
      repository: "library/nginx",
      tag: null,
      digest: "sha256:abcdef123456",
    });
    expect(parseImageRef("sha256:1234567890abcdef1234567890abcdef")).toBeNull();
    expect(parseImageRef("")).toBeNull();
  });
});

describe("parseWwwAuthenticate", () => {
  test("extracts realm, service, and scope from Bearer headers", () => {
    expect(
      parseWwwAuthenticate(
        'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"',
      ),
    ).toEqual({
      realm: "https://auth.docker.io/token",
      service: "registry.docker.io",
      scope: "repository:library/nginx:pull",
    });
  });

  test("ignores non-Bearer schemes or headers without a realm", () => {
    expect(parseWwwAuthenticate('Basic realm="Registry"')).toBeNull();
    expect(parseWwwAuthenticate('Bearer service="foo"')).toBeNull();
    expect(parseWwwAuthenticate(null)).toBeNull();
  });
});

describe("extractRepoDigests", () => {
  test("extracts normalized unique sha256 digests", () => {
    expect(
      extractRepoDigests([
        "jellyfin/jellyfin@sha256:AAA111",
        "docker.io/jellyfin/jellyfin@sha256:aaa111",
        "jellyfin/jellyfin@sha256:bbb222",
        "not-a-digest",
      ]),
    ).toEqual(["sha256:aaa111", "sha256:bbb222"]);
  });
});

describe("fetchRegistryDigest", () => {
  const ref = parseImageRef("jellyfin/jellyfin:10.11");
  if (!ref) throw new Error("expected parsed ref");

  test("completes Bearer token exchange and returns Docker-Content-Digest", async () => {
    const calls: string[] = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method ?? "GET"} ${url}`);
      const headers = new Headers(init?.headers);
      if (url.startsWith("https://auth.docker.io/token")) {
        return Response.json({ token: "tok-123", expires_in: 120 });
      }
      if (!headers.get("authorization")) {
        return new Response(null, {
          status: 401,
          headers: {
            "www-authenticate":
              'Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:jellyfin/jellyfin:pull"',
          },
        });
      }
      return new Response(null, {
        status: 200,
        headers: {
          "docker-content-digest": "sha256:NEWDIGEST123",
          "content-type": "application/vnd.oci.image.index.v1+json",
        },
      });
    }) as unknown as typeof fetch;

    const result = await fetchRegistryDigest(ref, { fetchFn: mockFetch });
    expect(result).toEqual({
      digest: "sha256:newdigest123",
      mediaType: "application/vnd.oci.image.index.v1+json",
      platformDigests: undefined,
    });
    expect(calls).toEqual([
      "HEAD https://registry-1.docker.io/v2/jellyfin/jellyfin/manifests/10.11",
      "GET https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Ajellyfin%2Fjellyfin%3Apull",
      "HEAD https://registry-1.docker.io/v2/jellyfin/jellyfin/manifests/10.11",
    ]);
  });

  test("checks platform manifests inside multi-arch index to prevent false positives", async () => {
    const mockFetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: {
            "docker-content-digest": "sha256:indexdigest",
            "content-type": "application/vnd.oci.image.index.v1+json",
          },
        });
      }
      return Response.json({
        manifests: [
          { digest: "sha256:amd64digest", platform: { os: "linux", architecture: "amd64" } },
          { digest: "sha256:arm64digest", platform: { os: "linux", architecture: "arm64" } },
        ],
      });
    }) as unknown as typeof fetch;

    const result = await fetchRegistryDigest(ref, {
      fetchFn: mockFetch,
      localDigests: ["sha256:amd64digest"],
      platform: { os: "linux", architecture: "amd64" },
    });
    expect(result.digest).toBe("sha256:indexdigest");
    expect(result.platformDigests).toEqual(["sha256:amd64digest"]);
  });

  test("reports rate limits and auth failures cleanly", async () => {
    const rateLimited = (async () =>
      new Response(null, { status: 429 })) as unknown as typeof fetch;
    const err = await fetchRegistryDigest(ref, { fetchFn: rateLimited }).catch((e) => e);
    expect(err).toBeInstanceOf(RegistryError);
    expect(err.message).toBe("Registry rate limit reached");

    const httpRealm = (async () =>
      new Response(null, {
        status: 401,
        headers: { "www-authenticate": 'Bearer realm="http://evil.internal/token"' },
      })) as unknown as typeof fetch;
    const authErr = await fetchRegistryDigest(ref, { fetchFn: httpRealm }).catch((e) => e);
    expect(authErr).toBeInstanceOf(RegistryError);
    expect(authErr.options.authRequired).toBe(true);
  });
});

describe("buildRecreateSpec", () => {
  test("strips default short-id hostname and separates extra networks", () => {
    const inspect: DockerInspect = {
      Id: "abcdef1234567890abcdef",
      Name: "/jellyfin",
      Image: "sha256:old",
      Config: {
        Image: "jellyfin/jellyfin:10.11",
        Hostname: "abcdef123456",
        Env: ["TZ=UTC"],
      },
      HostConfig: {
        NetworkMode: "media_net",
        RestartPolicy: { Name: "unless-stopped" },
      },
      NetworkSettings: {
        Networks: {
          proxy_net: { Aliases: ["jellyfin", "abcdef123456"] },
          media_net: { Aliases: ["media", "abcdef123456"] },
        },
      },
      State: { Running: true },
    };

    const spec = buildRecreateSpec(inspect);
    expect(spec.name).toBe("jellyfin");
    expect(spec.wasRunning).toBe(true);
    expect(spec.body.Hostname).toBeUndefined();
    expect(spec.body.NetworkingConfig).toEqual({
      EndpointsConfig: { media_net: { Aliases: ["media"] } },
    });
    expect(spec.extraNetworks).toEqual([{ name: "proxy_net", config: { Aliases: ["jellyfin"] } }]);
  });

  test("omits NetworkingConfig and Hostname for host-networked containers", () => {
    const inspect: DockerInspect = {
      Id: "1234567890abcdef",
      Name: "/homeassistant",
      Config: {
        Image: "ghcr.io/home-assistant/home-assistant:2026.12",
        Hostname: "custom-host",
        Domainname: "lan",
        MacAddress: "02:42:ac:11:00:02",
      },
      HostConfig: { NetworkMode: "host" },
      NetworkSettings: { Networks: { host: {} } },
      State: { Running: false },
    };

    const spec = buildRecreateSpec(inspect);
    expect(spec.wasRunning).toBe(false);
    expect(spec.body.Hostname).toBeUndefined();
    expect(spec.body.Domainname).toBeUndefined();
    expect(spec.body.MacAddress).toBeUndefined();
    expect(spec.body.NetworkingConfig).toBeUndefined();
    expect(spec.extraNetworks).toEqual([]);
  });
});

describe("ContainerUpdateManager", () => {
  function fakeDocker(overrides: Partial<DockerClient> = {}): DockerClient {
    return {
      inspectImage: async () => ({ Id: "sha256:img1", RepoDigests: [] }),
      distribution: async () => {
        throw new Error("not implemented");
      },
      inspect: async () => ({ Id: "c1", Name: "/app", Config: { Image: "nginx:alpine" } }),
      pullImage: async () => {},
      action: async () => {},
      renameContainer: async () => {},
      createContainer: async () => ({ Id: "c2" }),
      removeContainer: async () => {},
      connectNetwork: async () => {},
      list: async () => [],
      ...overrides,
    } as unknown as DockerClient;
  }

  const target = (partial: Partial<ContainerUpdateTarget> = {}): ContainerUpdateTarget => ({
    id: "c1",
    name: "app",
    label: "App",
    imageRef: "nginx:alpine",
    imageId: "sha256:img1",
    project: null,
    service: null,
    self: false,
    updatesEnabled: true,
    ...partial,
  });

  test("classifies available, up-to-date, local, pinned, and locally-pulled containers, deduplicating registry calls", async () => {
    let registryHits = 0;
    const mockFetch = (async () => {
      registryHits++;
      return new Response(null, {
        status: 200,
        headers: { "docker-content-digest": "sha256:remote-new" },
      });
    }) as unknown as typeof fetch;

    const images: Record<string, DockerImageInspect> = {
      "sha256:old": { Id: "sha256:old", RepoDigests: ["nginx@sha256:local-old"] },
      "sha256:same": { Id: "sha256:same", RepoDigests: ["caddy@sha256:remote-new"] },
      "sha256:localonly": { Id: "sha256:localonly", RepoDigests: [] },
      "sha256:stale": { Id: "sha256:stale", RepoDigests: ["redis@sha256:r1"] },
      "redis:7": { Id: "sha256:fresh-local", RepoDigests: ["redis@sha256:r2"] },
      "nginx:alpine": { Id: "sha256:old", RepoDigests: ["nginx@sha256:local-old"] },
      "caddy:2": { Id: "sha256:same", RepoDigests: ["caddy@sha256:remote-new"] },
    };

    const docker = fakeDocker({
      inspectImage: async (ref) => {
        const hit = images[ref];
        if (!hit) throw new Error("missing");
        return hit;
      },
    });

    const mgr = new ContainerUpdateManager(docker, true, () => {}, mockFetch);
    await mgr.checkAll([
      target({ id: "c-outdated", imageRef: "nginx:alpine", imageId: "sha256:old" }),
      target({ id: "c-outdated-dup", imageRef: "nginx:alpine", imageId: "sha256:old" }),
      target({ id: "c-uptodate", imageRef: "caddy:2", imageId: "sha256:same" }),
      target({ id: "c-local", imageRef: "myapp:dev", imageId: "sha256:localonly" }),
      target({ id: "c-pinned", imageRef: "nginx@sha256:fixed", imageId: "sha256:old" }),
      target({ id: "c-pulled", imageRef: "redis:7", imageId: "sha256:stale" }),
      target({ id: "c-disabled", imageRef: "nginx:alpine", updatesEnabled: false }),
    ]);

    // nginx:alpine (2 containers -> 1 call) + caddy:2 (1 call) = 2 total registry calls.
    expect(registryHits).toBe(2);
    expect(mgr.forContainer("c-outdated")?.status).toBe("available");
    expect(mgr.forContainer("c-outdated-dup")?.status).toBe("available");
    expect(mgr.forContainer("c-uptodate")?.status).toBe("up-to-date");
    expect(mgr.forContainer("c-local")?.status).toBe("local");
    expect(mgr.forContainer("c-pinned")?.status).toBe("pinned");
    expect(mgr.forContainer("c-pulled")?.status).toBe("available");
    expect(mgr.forContainer("c-disabled")).toBeNull();
    expect(mgr.state().lastCheckedAt).toBeGreaterThan(0);
  });

  test("falls back to Docker /distribution when registry requires authentication", async () => {
    const mockFetch = (async () => new Response(null, { status: 401 })) as unknown as typeof fetch;
    const docker = fakeDocker({
      inspectImage: async () => ({
        Id: "sha256:priv",
        RepoDigests: ["private.reg/app@sha256:old"],
      }),
      distribution: async () => ({ Descriptor: { digest: "sha256:new-from-docker" } }),
    });
    const mgr = new ContainerUpdateManager(docker, true, () => {}, mockFetch);
    const info = await mgr.checkOne(
      target({ id: "c-priv", imageRef: "private.reg/app:1", imageId: "sha256:priv" }),
    );
    expect(info.status).toBe("available");
    expect(info.remoteDigest).toBe("sha256:new-from-docker");
  });

  test("updates a standalone container via Docker API and marks it up-to-date", async () => {
    const steps: string[] = [];
    const phases: ContainerUpdatePhase[] = [];
    const docker = fakeDocker({
      inspect: async () => ({
        Id: "old-id-123456",
        Name: "/web",
        Image: "sha256:old",
        Config: { Image: "nginx:alpine", Hostname: "old-id-12345" },
        HostConfig: { NetworkMode: "net1" },
        NetworkSettings: { Networks: { net1: {}, net2: { Aliases: ["web"] } } },
        State: { Running: true },
      }),
      pullImage: async (img, tag) => {
        steps.push(`pull:${img}:${tag}`);
      },
      action: async (id, act) => {
        steps.push(`${act}:${id}`);
      },
      renameContainer: async (id, name) => {
        steps.push(`rename:${id}:${name.startsWith("web-moorse-old-") ? "backup" : name}`);
      },
      createContainer: async (name) => {
        steps.push(`create:${name}`);
        return { Id: "new-id-999999" };
      },
      connectNetwork: async (net, id) => {
        steps.push(`connect:${net}:${id}`);
      },
      removeContainer: async (id) => {
        steps.push(`remove:${id}`);
      },
      inspectImage: async () => ({
        Id: "sha256:new",
        RepoDigests: ["nginx@sha256:newdigest"],
      }),
    });

    const mgr = new ContainerUpdateManager(docker, true, () => {
      const p = mgr.state().updating["old-id-123456"];
      if (p && phases.at(-1) !== p) phases.push(p);
    });

    const result = await mgr.updateContainer(
      target({ id: "old-id-123456", name: "web", label: "Web" }),
      null,
    );

    expect(result.ok).toBe(true);
    expect(result.method).toBe("docker");
    expect(result.containerId).toBe("new-id-999999");
    expect(phases).toEqual(["pulling", "stopping", "recreating", "starting"]);
    expect(steps).toEqual([
      "pull:nginx:alpine",
      "stop:old-id-123456",
      "rename:old-id-123456:backup",
      "create:web",
      "connect:net2:new-id-999999",
      "start:new-id-999999",
      "remove:old-id-123456",
    ]);
    expect(mgr.forContainer("new-id-999999")?.status).toBe("up-to-date");
    expect(mgr.state().updating).toEqual({});
  });

  test("rolls back to the original container if starting the recreated container fails", async () => {
    const steps: string[] = [];
    const docker = fakeDocker({
      inspect: async () => ({
        Id: "old-1",
        Name: "/web",
        Config: { Image: "nginx:alpine" },
        HostConfig: { NetworkMode: "bridge" },
        State: { Running: true },
      }),
      pullImage: async () => {
        steps.push("pull");
      },
      action: async (id, act) => {
        steps.push(`${act}:${id}`);
        if (id === "new-1" && act === "start") throw new Error("port 80 already allocated");
      },
      renameContainer: async (id, name) => {
        steps.push(`rename:${id}:${name.includes("-moorse-old-") ? "backup" : name}`);
      },
      createContainer: async () => {
        steps.push("create");
        return { Id: "new-1" };
      },
      removeContainer: async (id, force) => {
        steps.push(`remove:${id}:${force}`);
      },
    });

    const mgr = new ContainerUpdateManager(docker, true);
    const err = await mgr
      .updateContainer(target({ id: "old-1", name: "web", label: "Web" }), null)
      .catch((e) => e);

    expect(err).toBeInstanceOf(Error);
    expect(err.message).toContain("rolled back");
    expect(steps).toEqual([
      "pull",
      "stop:old-1",
      "rename:old-1:backup",
      "create",
      "start:new-1",
      "remove:new-1:true",
      "rename:old-1:web",
      "start:old-1",
    ]);
  });

  test("uses Compose single-service update when stack is editable", async () => {
    const docker = fakeDocker({
      list: async () =>
        [
          {
            Id: "recreated-jf",
            Names: ["/jellyfin"],
            Image: "jellyfin/jellyfin:10.11",
            State: "running",
            Status: "Up 2s",
            Created: 1,
            Labels: {
              "com.docker.compose.project": "media",
              "com.docker.compose.service": "jellyfin",
            },
            Ports: null,
          },
        ] as DockerListEntry[],
      inspectImage: async () => ({
        Id: "sha256:new",
        RepoDigests: ["jellyfin/jellyfin@sha256:fresh"],
      }),
    });

    const compose = {
      canUpdateService: (project: string) => project === "media",
      updateService: async (_project: string, service: string) => ({
        ok: true,
        lines: [
          `$ docker compose pull ${service}`,
          `$ docker compose up --detach --no-deps ${service}`,
        ],
      }),
    };

    const mgr = new ContainerUpdateManager(docker, true);
    const result = await mgr.updateContainer(
      target({
        id: "old-jf",
        name: "jellyfin",
        label: "Jellyfin",
        imageRef: "jellyfin/jellyfin:10.11",
        project: "media",
        service: "jellyfin",
      }),
      compose,
    );
    expect(result).toMatchObject({
      ok: true,
      containerId: "recreated-jf",
      method: "compose",
    });
    expect(mgr.forContainer("recreated-jf")?.status).toBe("up-to-date");
  });
});

describe("update API endpoints and demo mode", () => {
  const hubs: Hub[] = [];
  afterAll(() => {
    for (const h of hubs) h.stop();
  });

  function setup(yaml = "") {
    const env = readEnv({ MOORSE_DEMO: "1", MOORSE_STATIC: "/nonexistent" });
    const hub = new Hub(parseConfig(yaml, "/nonexistent", {}), env);
    hub.start();
    hubs.push(hub);
    const app = createApp(hub, env);
    const call = (path: string, init: RequestInit = {}) =>
      app.request(path, init, { peer: "127.0.0.1" });
    return { call };
  }

  test("demo mode starts with available updates and supports check + container update", async () => {
    const { call } = setup();
    const initial = (await (await call("/api/state")).json()) as DashState;
    const atlas = initial.machines.find((m) => m.id === "atlas");
    expect(atlas?.updates.enabled).toBe(true);

    const outdated = (atlas?.containers ?? []).filter((c) => c.update?.status === "available");
    expect(outdated.map((c) => c.name).sort()).toEqual(["grafana", "jellyfin"]);
    const target = outdated[0];
    if (!target) throw new Error("expected an outdated demo container");

    // CSRF header is required for check and update.
    expect((await call("/api/machines/atlas/updates/check", { method: "POST" })).status).toBe(403);
    expect(
      (await call(`/api/machines/atlas/containers/${target.id}/update`, { method: "POST" })).status,
    ).toBe(403);

    // Check updates works with header.
    const checkRes = await call("/api/machines/atlas/updates/check", {
      method: "POST",
      headers: { "x-moorse": "1" },
    });
    expect(checkRes.status).toBe(200);

    // Update one container and verify it transitions to up-to-date with a new id.
    const updateRes = await call(`/api/machines/atlas/containers/${target.id}/update`, {
      method: "POST",
      headers: { "x-moorse": "1" },
    });
    expect(updateRes.status).toBe(200);
    const result = (await updateRes.json()) as ContainerUpdateResult;
    expect(result.ok).toBe(true);
    expect(result.containerId).not.toBe(target.id);
    expect(result.lines.length).toBeGreaterThan(0);

    const after = (await (await call("/api/state")).json()) as DashState;
    const updatedContainer = after.machines
      .find((m) => m.id === "atlas")
      ?.containers.find((c) => c.id === result.containerId);
    expect(updatedContainer?.name).toBe(target.name);
    expect(updatedContainer?.update?.status).toBe("up-to-date");
  });

  test("read-only mode blocks update checks and container updates", async () => {
    const { call } = setup("actions:\n  enabled: false\n");
    expect(
      (
        await call("/api/machines/atlas/updates/check", {
          method: "POST",
          headers: { "x-moorse": "1" },
        })
      ).status,
    ).toBe(403);
  });

  test("agent-state defaults missing updates fields from older moorse versions", () => {
    const legacy = JSON.stringify({
      info: null,
      sample: null,
      fs: [],
      docker: { available: true, error: null },
      containers: [
        {
          id: "abc",
          name: "web",
          label: "Web",
          image: "nginx:alpine",
          state: "running",
          health: null,
          exitCode: null,
          startedAt: 1000,
          finishedAt: null,
          createdAt: 1000,
          restarts: 0,
          project: null,
          group: null,
          ports: [],
          url: null,
          icon: null,
          self: false,
          cpu: 1,
          mem: 1000,
          memLimit: null,
          netRx: null,
          netTx: null,
          cpuHistory: [],
          memHistory: [],
        },
      ],
    });
    const parsed = readAgentState(legacy);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.state.updates).toEqual({
        enabled: false,
        checking: false,
        lastCheckedAt: null,
        updating: {},
      });
      expect(parsed.state.containers[0]?.update).toBeNull();
    }
  });
});
