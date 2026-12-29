import type {
  ContainerUpdateInfo,
  ContainerUpdatePhase,
  ContainerUpdateResult,
  UpdatesState,
} from "../shared/types";
import type { ContainerUpdateTarget } from "./containers";
import type {
  DockerClient,
  DockerImageInspect,
  DockerInspect,
  DockerNetworkEndpoint,
} from "./docker";
import { errorMessage, log, mapPool } from "./util";

/**
 * Checks container images against OCI/Docker registries for newer digests,
 * and updates containers either through Docker Compose or by pulling the new
 * image and recreating the container via the Docker Engine API with automatic
 * rollback on failure.
 */

const MANIFEST_ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const INDEX_MEDIA_TYPES = new Set([
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
]);

const DEFAULT_REGISTRY = "registry-1.docker.io";

export interface ParsedImageRef {
  raw: string;
  /** Registry host[:port], e.g. "registry-1.docker.io", "ghcr.io", "localhost:5000". */
  registry: string;
  /** Normalized repository path, e.g. "library/nginx", "jellyfin/jellyfin". */
  repository: string;
  /** Tag name, or null if referenced only by digest. */
  tag: string | null;
  /** Pinned digest ("sha256:..."), if explicitly written in the image reference. */
  digest: string | null;
  /** Image name without tag/digest, suitable for Docker's `fromImage` pull parameter. */
  pullImage: string;
  /** Normalized cache key for deduplicating registry checks. */
  key: string;
}

/**
 * Parses a Docker image reference into registry, repository, tag and digest.
 * Returns null for raw sha256 image IDs or empty references.
 */
export function parseImageRef(raw: string): ParsedImageRef | null {
  const trimmed = raw.trim();
  if (!trimmed || /^sha256:[0-9a-f]{12,}$/i.test(trimmed)) return null;

  let rest = trimmed;
  let digest: string | null = null;
  const at = rest.indexOf("@");
  if (at !== -1) {
    digest = rest.slice(at + 1).trim() || null;
    rest = rest.slice(0, at);
  }
  if (!rest) return null;

  // Separate tag from the last path segment (so a registry port like localhost:5000 is preserved).
  const lastSlash = rest.lastIndexOf("/");
  const lastColon = rest.lastIndexOf(":");
  let namePart = rest;
  let tag: string | null = null;
  if (lastColon > lastSlash) {
    tag = rest.slice(lastColon + 1) || null;
    namePart = rest.slice(0, lastColon);
  }
  if (!namePart) return null;

  const segments = namePart.split("/");
  const firstSegment = segments[0] ?? "";
  let registry = DEFAULT_REGISTRY;
  let repository: string;
  if (
    segments.length >= 2 &&
    (firstSegment.includes(".") || firstSegment.includes(":") || firstSegment === "localhost")
  ) {
    const host = firstSegment.toLowerCase();
    registry = host === "docker.io" || host === "index.docker.io" ? DEFAULT_REGISTRY : host;
    repository = segments.slice(1).join("/");
  } else {
    repository = namePart;
  }

  if (registry === DEFAULT_REGISTRY && !repository.includes("/")) {
    repository = `library/${repository}`;
  }
  if (!tag && !digest) tag = "latest";

  const pullImage =
    registry === DEFAULT_REGISTRY
      ? repository.startsWith("library/")
        ? repository.slice("library/".length)
        : repository
      : `${registry}/${repository}`;

  const key = `${registry}/${repository}:${tag ?? ""}${digest ? `@${digest}` : ""}`;
  return { raw: trimmed, registry, repository, tag, digest, pullImage, key };
}

export interface BearerChallenge {
  realm: string;
  service?: string;
  scope?: string;
}

/** Parses an HTTP `Www-Authenticate: Bearer realm="...",service="...",scope="..."` header. */
export function parseWwwAuthenticate(header: string | null): BearerChallenge | null {
  if (!header || !/^bearer\s+/i.test(header)) return null;
  const params: Record<string, string> = {};
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]*))/g;
  for (const match of header.slice(header.indexOf(" ") + 1).matchAll(re)) {
    const key = match[1]?.toLowerCase();
    const value = match[2] ?? match[3] ?? "";
    if (key) params[key] = value;
  }
  if (!params.realm) return null;
  return {
    realm: params.realm,
    ...(params.service ? { service: params.service } : {}),
    ...(params.scope ? { scope: params.scope } : {}),
  };
}

function isLoopbackHost(host: string): boolean {
  const hostname =
    host
      .replace(/^\[|\]$/g, "")
      .split(":")[0]
      ?.toLowerCase() ?? "";
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
}

function isAllowedRealm(realm: string, registry: string): boolean {
  let url: URL;
  try {
    url = new URL(realm);
  } catch {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:" && isLoopbackHost(registry) && isLoopbackHost(url.host)) {
    return true;
  }
  return false;
}

/** Extracts `sha256:...` digests from an image's `RepoDigests` list. */
export function extractRepoDigests(repoDigests: readonly string[] | null | undefined): string[] {
  const out: string[] = [];
  for (const entry of repoDigests ?? []) {
    const at = entry.lastIndexOf("@");
    if (at === -1) continue;
    const digest = entry
      .slice(at + 1)
      .trim()
      .toLowerCase();
    if (digest.startsWith("sha256:") && !out.includes(digest)) out.push(digest);
  }
  return out;
}

export class RegistryError extends Error {
  override name = "RegistryError";
  constructor(
    message: string,
    readonly options: { status?: number; authRequired?: boolean; rateLimited?: boolean } = {},
  ) {
    super(message);
  }
}

export interface RemoteDigestResult {
  digest: string;
  mediaType: string | null;
  /** Platform-specific manifest digests when the remote tag is a multi-arch index. */
  platformDigests?: string[];
}

export interface RegistryLookupOptions {
  fetchFn?: typeof fetch;
  tokenCache?: Map<string, { token: string; expiresAt: number }>;
  platform?: { os?: string; architecture?: string; variant?: string };
  localDigests?: readonly string[];
  timeoutMs?: number;
}

/**
 * Queries an OCI/Docker v2 registry for a tag's manifest digest using `HEAD`
 * (which does not consume Docker Hub pull rate limits). If the remote digest
 * points to a multi-arch index that doesn't directly match `localDigests`,
 * inspects the index to avoid false positives on platform-specific pulls.
 */
export async function fetchRegistryDigest(
  ref: ParsedImageRef,
  options: RegistryLookupOptions = {},
): Promise<RemoteDigestResult> {
  if (!ref.tag) throw new RegistryError("Image has no tag");
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? 12_000;
  const scheme = isLoopbackHost(ref.registry) ? "http" : "https";
  const manifestUrl = `${scheme}://${ref.registry}/v2/${ref.repository}/manifests/${encodeURIComponent(ref.tag)}`;

  const doHead = (token: string | null) =>
    fetchFn(manifestUrl, {
      method: "HEAD",
      headers: {
        accept: MANIFEST_ACCEPT,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });

  let token: string | null = null;
  let response = await doHead(null);

  if (response.status === 401) {
    const challenge = parseWwwAuthenticate(response.headers.get("www-authenticate"));
    if (challenge && isAllowedRealm(challenge.realm, ref.registry)) {
      token = await fetchBearerToken(challenge, fetchFn, options.tokenCache, timeoutMs);
      if (token) response = await doHead(token);
    }
  }

  if (response.status === 401 || response.status === 403) {
    throw new RegistryError("Registry authentication required", {
      status: response.status,
      authRequired: true,
    });
  }
  if (response.status === 429) {
    throw new RegistryError("Registry rate limit reached", { status: 429, rateLimited: true });
  }
  if (response.status === 404) {
    throw new RegistryError("Tag not found in registry", { status: 404 });
  }
  if (!response.ok) {
    throw new RegistryError(`Registry returned HTTP ${response.status}`, {
      status: response.status,
    });
  }

  const digest = response.headers.get("docker-content-digest")?.trim().toLowerCase() ?? null;
  const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim() ?? null;
  if (!digest?.startsWith("sha256:")) {
    throw new RegistryError("Registry did not return a manifest digest");
  }

  // If the top-level index digest doesn't match local RepoDigests, inspect the
  // multi-arch index to see if the local digest matches our platform's manifest.
  let platformDigests: string[] | undefined;
  const local = options.localDigests ?? [];
  if (
    local.length > 0 &&
    !local.includes(digest) &&
    mediaType !== null &&
    INDEX_MEDIA_TYPES.has(mediaType)
  ) {
    try {
      const idxRes = await fetchFn(manifestUrl, {
        method: "GET",
        headers: {
          accept: mediaType,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (idxRes.ok) {
        const body = (await idxRes.json()) as {
          manifests?: {
            digest?: string;
            platform?: { os?: string; architecture?: string; variant?: string };
          }[];
        };
        const plat = options.platform;
        platformDigests = (body.manifests ?? []).flatMap((m) => {
          if (!m.digest) return [];
          if (plat?.os && plat?.architecture) {
            if (m.platform?.os !== plat.os || m.platform?.architecture !== plat.architecture) {
              return [];
            }
            if (plat.variant && m.platform?.variant && m.platform.variant !== plat.variant) {
              return [];
            }
          }
          return [m.digest.toLowerCase()];
        });
      }
    } catch {
      // Best-effort index check; fall back to top-level digest comparison.
    }
  }

  return { digest, mediaType, platformDigests };
}

async function fetchBearerToken(
  challenge: BearerChallenge,
  fetchFn: typeof fetch,
  cache: Map<string, { token: string; expiresAt: number }> | undefined,
  timeoutMs: number,
): Promise<string | null> {
  const url = new URL(challenge.realm);
  if (challenge.service) url.searchParams.set("service", challenge.service);
  if (challenge.scope) url.searchParams.set("scope", challenge.scope);
  const key = url.toString();

  const cached = cache?.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const response = await fetchFn(key, {
    method: "GET",
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) return null;
  const body = (await response.json().catch(() => null)) as {
    token?: string;
    access_token?: string;
    expires_in?: number;
  } | null;
  const token = body?.token ?? body?.access_token ?? null;
  if (token && cache) {
    const ttl = Math.min(300, Math.max(30, body?.expires_in ?? 60)) * 1000;
    cache.set(key, { token, expiresAt: Date.now() + ttl - 5000 });
  }
  return token;
}

export interface RecreateSpec {
  name: string;
  body: Record<string, unknown>;
  extraNetworks: { name: string; config: Record<string, unknown> }[];
  wasRunning: boolean;
}

/**
 * Builds the `POST /containers/create` payload and secondary network attachments
 * from a container's full `GET /containers/{id}/json` inspect response.
 */
export function buildRecreateSpec(inspect: DockerInspect): RecreateSpec {
  const name = (inspect.Name ?? "").replace(/^\//, "");
  const shortId = inspect.Id.slice(0, 12);
  const networkMode = inspect.HostConfig?.NetworkMode ?? "";
  const sharedNet =
    networkMode === "host" || networkMode === "none" || networkMode.startsWith("container:");

  const config: Record<string, unknown> = { ...(inspect.Config ?? {}) };
  if (sharedNet || config.Hostname === shortId) delete config.Hostname;
  if (sharedNet) {
    delete config.Domainname;
    delete config.MacAddress;
  }

  const hostConfig: Record<string, unknown> = { ...(inspect.HostConfig ?? {}) };
  const body: Record<string, unknown> = { ...config, HostConfig: hostConfig };

  const extraNetworks: { name: string; config: Record<string, unknown> }[] = [];
  if (!sharedNet && inspect.NetworkSettings?.Networks) {
    const entries = Object.entries(inspect.NetworkSettings.Networks);
    if (entries.length > 0) {
      // Pick the HostConfig.NetworkMode network as primary when present.
      const primaryIndex = entries.findIndex(([netName]) => netName === networkMode);
      const primaryEntry = primaryIndex > 0 ? entries[primaryIndex] : entries[0];
      const ordered =
        primaryIndex > 0 && primaryEntry
          ? [primaryEntry, ...entries.filter((_, i) => i !== primaryIndex)]
          : entries;

      const sanitizeEndpoint = (endpoint: DockerNetworkEndpoint) => {
        const out: Record<string, unknown> = {};
        if (endpoint.Aliases && endpoint.Aliases.length > 0) {
          const aliases = endpoint.Aliases.filter((a) => a !== shortId && a !== inspect.Id);
          if (aliases.length > 0) out.Aliases = aliases;
        }
        if (endpoint.Links && endpoint.Links.length > 0) out.Links = endpoint.Links;
        if (endpoint.IPAMConfig) out.IPAMConfig = endpoint.IPAMConfig;
        if (endpoint.DriverOpts) out.DriverOpts = endpoint.DriverOpts;
        return out;
      };

      const first = ordered[0];
      if (first) {
        const [primaryName, primaryEndpoint] = first;
        body.NetworkingConfig = {
          EndpointsConfig: {
            [primaryName]: sanitizeEndpoint(primaryEndpoint),
          },
        };
      }
      for (const [netName, endpoint] of ordered.slice(1)) {
        extraNetworks.push({ name: netName, config: sanitizeEndpoint(endpoint) });
      }
    }
  }

  const wasRunning = inspect.State?.Running === true || inspect.State?.Restarting === true;
  return { name, body, extraNetworks, wasRunning };
}

export interface ComposeServiceUpdater {
  canUpdateService(project: string): boolean;
  updateService(
    project: string,
    service: string,
    options: {
      onPhase?: (phase: ContainerUpdatePhase) => void;
      onLine?: (line: string) => void;
    },
  ): Promise<{ ok: boolean; lines: string[]; error?: string }>;
}

/**
 * Manages image update checks and container updates on a single Docker host.
 */
export class ContainerUpdateManager {
  private results = new Map<string, ContainerUpdateInfo>();
  private updating = new Map<string, ContainerUpdatePhase>();
  private tokenCache = new Map<string, { token: string; expiresAt: number }>();
  private checking = false;
  private lastCheckedAt: number | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly docker: DockerClient,
    private readonly enabled: boolean,
    private readonly onChange: () => void = () => {},
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  state(): UpdatesState {
    return {
      enabled: this.enabled,
      checking: this.checking,
      lastCheckedAt: this.lastCheckedAt,
      updating: Object.fromEntries(this.updating),
    };
  }

  forContainer(id: string): ContainerUpdateInfo | null {
    return this.results.get(id) ?? null;
  }

  isUpdating(id: string): boolean {
    return this.updating.has(id);
  }

  /** Drops cached update results for containers that no longer exist. */
  prune(aliveIds: ReadonlySet<string>): void {
    for (const id of this.results.keys()) {
      if (!aliveIds.has(id)) this.results.delete(id);
    }
  }

  /** Checks all eligible containers on the machine, deduplicating identical image tags. */
  async checkAll(targets: readonly ContainerUpdateTarget[]): Promise<void> {
    if (!this.enabled) return;
    if (this.inFlight) return this.inFlight;

    const run = (async () => {
      this.checking = true;
      this.onChange();
      try {
        const eligible = targets.filter((t) => t.updatesEnabled);
        // Deduplicate remote registry lookups by normalized image ref within one sweep.
        const remoteCache = new Map<string, Promise<RemoteDigestResult | { error: string }>>();

        await mapPool(eligible, 4, async (target) => {
          const info = await this.evaluateTarget(target, remoteCache);
          this.results.set(target.id, info);
        });
        this.lastCheckedAt = Date.now();
      } finally {
        this.checking = false;
        this.inFlight = null;
        this.onChange();
      }
    })();

    this.inFlight = run;
    return run;
  }

  /** Checks a single container immediately and stores the result. */
  async checkOne(target: ContainerUpdateTarget): Promise<ContainerUpdateInfo> {
    if (!target.updatesEnabled) {
      const info: ContainerUpdateInfo = {
        status: "unknown",
        localDigest: null,
        remoteDigest: null,
        checkedAt: Date.now(),
        error: "Update checks are disabled for this container",
      };
      this.results.set(target.id, info);
      this.onChange();
      return info;
    }

    const previous = this.results.get(target.id);
    this.results.set(target.id, {
      status: "checking",
      localDigest: previous?.localDigest ?? null,
      remoteDigest: previous?.remoteDigest ?? null,
      checkedAt: previous?.checkedAt ?? null,
      error: null,
    });
    this.onChange();

    const info = await this.evaluateTarget(target, new Map());
    this.results.set(target.id, info);
    this.onChange();
    return info;
  }

  private async evaluateTarget(
    target: ContainerUpdateTarget,
    remoteCache: Map<string, Promise<RemoteDigestResult | { error: string }>>,
  ): Promise<ContainerUpdateInfo> {
    const checkedAt = Date.now();
    const parsed = parseImageRef(target.imageRef);
    if (!parsed) {
      return {
        status: "local",
        localDigest: null,
        remoteDigest: null,
        checkedAt,
        error: null,
      };
    }
    if (parsed.digest) {
      return {
        status: "pinned",
        localDigest: parsed.digest.toLowerCase(),
        remoteDigest: parsed.digest.toLowerCase(),
        checkedAt,
        error: null,
      };
    }

    // 1. Inspect the container's current local image to get its RepoDigests & platform.
    let containerImg: DockerImageInspect | null = null;
    if (target.imageId) {
      containerImg = await this.docker.inspectImage(target.imageId).catch(() => null);
    }
    if (!containerImg) {
      containerImg = await this.docker.inspectImage(target.imageRef).catch(() => null);
    }

    const localDigests = extractRepoDigests(containerImg?.RepoDigests);
    const localDigest = localDigests[0] ?? null;

    // 2. Check if the tag already points to a newer locally-pulled image on the host.
    if (target.imageId) {
      const tagImg = await this.docker.inspectImage(target.imageRef).catch(() => null);
      if (tagImg?.Id && tagImg.Id !== target.imageId) {
        const tagDigests = extractRepoDigests(tagImg.RepoDigests);
        return {
          status: "available",
          localDigest: localDigest ?? target.imageId,
          remoteDigest: tagDigests[0] ?? tagImg.Id,
          checkedAt,
          error: null,
        };
      }
    }

    // 3. Locally built images have no RepoDigests.
    if (localDigests.length === 0) {
      return {
        status: "local",
        localDigest: null,
        remoteDigest: null,
        checkedAt,
        error: null,
      };
    }

    // 4. Query remote registry (deduplicated per sweep by image ref).
    const platform = {
      os: containerImg?.Os,
      architecture: containerImg?.Architecture,
      variant: containerImg?.Variant,
    };
    let lookup = remoteCache.get(parsed.key);
    if (!lookup) {
      lookup = this.lookupRemote(parsed, localDigests, platform);
      remoteCache.set(parsed.key, lookup);
    }
    const remote = await lookup;

    if ("error" in remote) {
      return {
        status: "error",
        localDigest,
        remoteDigest: null,
        checkedAt,
        error: remote.error,
      };
    }

    const matched =
      localDigests.includes(remote.digest) ||
      (remote.platformDigests?.some((d) => localDigests.includes(d)) ?? false);

    return {
      status: matched ? "up-to-date" : "available",
      localDigest,
      remoteDigest: remote.digest,
      checkedAt,
      error: null,
    };
  }

  private async lookupRemote(
    ref: ParsedImageRef,
    localDigests: readonly string[],
    platform: { os?: string; architecture?: string; variant?: string },
  ): Promise<RemoteDigestResult | { error: string }> {
    try {
      return await fetchRegistryDigest(ref, {
        fetchFn: this.fetchFn,
        tokenCache: this.tokenCache,
        platform,
        localDigests,
      });
    } catch (error) {
      // Fall back to Docker Engine's `/distribution/{ref}/json` (handles private daemon auth).
      try {
        const dist = await this.docker.distribution(ref.raw);
        const digest = dist.Descriptor?.digest?.toLowerCase();
        if (digest?.startsWith("sha256:")) {
          return { digest, mediaType: dist.Descriptor?.mediaType ?? null };
        }
      } catch {
        // Keep the original registry error below.
      }
      return { error: errorMessage(error) };
    }
  }

  /**
   * Pulls the latest image and recreates a container. Uses `docker compose` when
   * the container belongs to an editable Compose stack; otherwise pulls and
   * recreates directly through the Docker Engine API with automatic rollback.
   */
  async updateContainer(
    target: ContainerUpdateTarget,
    compose: ComposeServiceUpdater | null,
  ): Promise<ContainerUpdateResult> {
    if (this.updating.has(target.id)) {
      throw new Error(`${target.label} is already updating`);
    }

    const setPhase = (phase: ContainerUpdatePhase) => {
      this.updating.set(target.id, phase);
      this.onChange();
    };

    try {
      // Path 1: Managed Compose service in an editable stack.
      if (target.project && target.service && compose?.canUpdateService(target.project)) {
        setPhase("pulling");
        const outcome = await compose.updateService(target.project, target.service, {
          onPhase: setPhase,
        });
        if (!outcome.ok) {
          throw new Error(outcome.error ?? `Compose update failed for ${target.label}`);
        }
        // Locate the recreated container by Compose labels or name.
        const entries = await this.docker.list();
        const fresh =
          entries.find(
            (e) =>
              e.Labels?.["com.docker.compose.project"] === target.project &&
              e.Labels?.["com.docker.compose.service"] === target.service,
          ) ?? entries.find((e) => (e.Names[0] ?? "").replace(/^\//, "") === target.name);
        const newId = fresh?.Id ?? target.id;
        await this.markUpdated(target.id, newId, target.imageRef);
        return {
          ok: true,
          containerId: newId,
          method: "compose",
          message: `Updated ${target.label} via Compose`,
          lines: outcome.lines,
        };
      }

      // Path 2: Direct Docker Engine API pull + rename-backup + recreate + rollback.
      return await this.updateViaDocker(target, setPhase);
    } finally {
      this.updating.delete(target.id);
      this.onChange();
    }
  }

  private async updateViaDocker(
    target: ContainerUpdateTarget,
    setPhase: (phase: ContainerUpdatePhase) => void,
  ): Promise<ContainerUpdateResult> {
    const lines: string[] = [];
    const note = (line: string) => {
      lines.push(line);
      if (lines.length > 200) lines.splice(0, lines.length - 200);
    };

    const inspect = await this.docker.inspect(target.id);
    const imageRef = inspect.Config?.Image || target.imageRef;
    const parsed = parseImageRef(imageRef);
    if (!parsed?.tag || parsed.digest) {
      throw new Error(
        parsed?.digest
          ? `${target.label} is pinned to a fixed digest and cannot be updated automatically`
          : `${target.label} uses an untagged local image that cannot be pulled`,
      );
    }

    // 1. Pull latest image before touching the existing container.
    setPhase("pulling");
    note(`Pulling ${imageRef}…`);
    await this.docker.pullImage(parsed.pullImage, parsed.tag, (line) => note(line));
    note(`Pulled ${imageRef}`);

    const spec = buildRecreateSpec(inspect);
    if (!spec.name) throw new Error("Container has no name to recreate");
    const backupName = `${spec.name}-moorse-old-${Date.now()}`;

    // 2. Stop the old container if it is running.
    if (spec.wasRunning) {
      setPhase("stopping");
      note(`Stopping ${spec.name}…`);
      await this.docker.action(target.id, "stop");
    }

    // 3. Rename old container to a backup name so we can roll back if creation/start fails.
    setPhase("recreating");
    const autoRemove = inspect.HostConfig?.AutoRemove === true;
    if (!autoRemove) {
      await this.docker.renameContainer(target.id, backupName);
    }

    let newId: string | null = null;
    try {
      note(`Creating new ${spec.name}…`);
      const created = await this.docker.createContainer(spec.name, spec.body);
      newId = created.Id;

      for (const extra of spec.extraNetworks) {
        await this.docker.connectNetwork(extra.name, newId, extra.config);
      }

      if (spec.wasRunning) {
        setPhase("starting");
        note(`Starting ${spec.name}…`);
        await this.docker.action(newId, "start");
      }
    } catch (error) {
      log("warn", `Recreating ${spec.name} failed, rolling back:`, error);
      // Roll back cleanly: remove broken new container, restore old name & running state.
      if (newId) await this.docker.removeContainer(newId, true).catch(() => {});
      if (!autoRemove) {
        await this.docker.renameContainer(target.id, spec.name).catch(() => {});
        if (spec.wasRunning) await this.docker.action(target.id, "start").catch(() => {});
      }
      throw new Error(`Update failed (rolled back): ${errorMessage(error)}`);
    }

    // 4. Remove the old backup container (preserving volumes).
    if (!autoRemove) {
      await this.docker.removeContainer(target.id, false).catch((error) => {
        log("warn", `Could not remove previous container ${backupName}:`, error);
      });
    }

    note(`Updated ${spec.name}`);
    await this.markUpdated(target.id, newId, imageRef);

    return {
      ok: true,
      containerId: newId,
      method: "docker",
      message: `Updated ${target.label}`,
      lines,
    };
  }

  private async markUpdated(oldId: string, newId: string, imageRef: string): Promise<void> {
    if (oldId !== newId) this.results.delete(oldId);
    const img = await this.docker.inspectImage(imageRef).catch(() => null);
    const digest = extractRepoDigests(img?.RepoDigests)[0] ?? null;
    this.results.set(newId, {
      status: "up-to-date",
      localDigest: digest,
      remoteDigest: digest,
      checkedAt: Date.now(),
      error: null,
    });
  }
}
