// The plugin's standard server layout (Q66): rootless podman quadlets for one
// dedicated user with linger. One private podman network joins Postgres with
// pgvector, a valkey cache, the Honcho API, the background processor (deriver)
// and the embedding model (TEI); containers reach each other by container name.
// Only the API port is published (in the API's own quadlet, where the probe
// reads it). Pure: no I/O here.
import { SAFE_ARG } from "./ssh.js";

export interface PodmanImages {
  honcho: string;
  postgres: string;
  cache: string;
  embeddings: string;
}

export interface PodmanLayout {
  /** The Linux user that owns the containers (created with linger by bootstrap). */
  user: string;
  /** Prefix for every unit, container, volume, network and file name. Ends with "-". */
  prefix: string;
  /** Where the API listens on the server. 127.0.0.1 unless the user opens it up. */
  bindAddress: string;
  apiPort: number;
  images: PodmanImages;
  /** The Hugging Face model id TEI serves; the vectors in the database come from it. */
  embeddingModel: string;
  embeddingDimensions: number;
}

/** Pinned images. Upgrades swap the honcho tag (podman-changes.ts). */
export const PODMAN_IMAGES: PodmanImages = {
  honcho: "ghcr.io/plastic-labs/honcho:v3.6.1",
  postgres: "docker.io/pgvector/pgvector:0.8.1-pg15",
  cache: "docker.io/valkey/valkey:8.1.11",
  embeddings: "ghcr.io/huggingface/text-embeddings-inference:cpu-1.9.3",
};

export const PODMAN_DEFAULTS: PodmanLayout = {
  user: "honcho",
  prefix: "honcho-",
  bindAddress: "127.0.0.1",
  apiPort: 8000,
  images: PODMAN_IMAGES,
  // As hd02 runs it.
  embeddingModel: "BAAI/bge-large-en-v1.5",
  embeddingDimensions: 1024,
};

/** Every container, volume and the network carry this label. */
export const PODMAN_LABEL = "io.bb.honcho=1";

/** Ports inside the network. Only the API is published. */
export const NET_PORTS = { api: 8000, postgres: 5432, cache: 6379, embeddings: 8081 } as const;

const USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const PREFIX = /^[a-z][a-z0-9-]{0,30}-$/;
const IPV4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/;
const IMAGE = /^[a-z0-9][a-z0-9._/-]*(?::[A-Za-z0-9._-]{1,128})?(?:@sha256:[a-f0-9]{64})?$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validImage(image: string): boolean { return IMAGE.test(image) && image.includes("/") && SAFE_ARG.test(image); }

/** Fills defaults and validates every field; throws a plain-words Error. */
export function podmanLayout(input: Partial<Omit<PodmanLayout, "images">> & { images?: Partial<PodmanImages> } = {}): PodmanLayout {
  const layout: PodmanLayout = {
    ...PODMAN_DEFAULTS,
    ...Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined)),
    images: { ...PODMAN_IMAGES, ...Object.fromEntries(Object.entries(input.images ?? {}).filter(([, v]) => v !== undefined)) },
  } as PodmanLayout;
  if (!USER.test(layout.user)) throw new Error("The server user name can only have lowercase letters, digits, - and _.");
  if (!PREFIX.test(layout.prefix)) throw new Error("The name prefix must be lowercase letters, digits and -, and end with -.");
  if (!IPV4.test(layout.bindAddress)) throw new Error("The listen address must be an IPv4 address such as 127.0.0.1.");
  if (!Number.isInteger(layout.apiPort) || layout.apiPort < 1024 || layout.apiPort > 65535) throw new Error("The port must be a number from 1024 to 65535.");
  for (const [role, image] of Object.entries(layout.images)) if (!validImage(image)) throw new Error(`The ${role} image name isn't valid.`);
  if (!MODEL.test(layout.embeddingModel)) throw new Error("The embedding model must look like owner/name.");
  if (!Number.isInteger(layout.embeddingDimensions) || layout.embeddingDimensions < 64 || layout.embeddingDimensions > 8192) throw new Error("The embedding size isn't valid.");
  return layout;
}

export type Role = "db" | "cache" | "embeddings" | "api" | "deriver";
/** Start order: the database and cache before the API, the API before the deriver. */
export const ROLES: Role[] = ["db", "cache", "embeddings", "api", "deriver"];
export const VOLUMES = ["db", "cache", "models"] as const;

/** systemd unit and podman object names for a layout. */
export function layoutNames(prefix: string) {
  const container = (role: Role) => `${prefix}${role}`;
  return {
    network: `${prefix}net`,
    networkUnit: `${prefix}net-network.service`,
    container,
    /** The host name other containers use. */
    host: container,
    unit: (role: Role) => `${prefix}${role}.service`,
    units: ROLES.map(role => `${prefix}${role}.service`),
    volume: (name: (typeof VOLUMES)[number]) => `${prefix}${name}`,
    volumes: VOLUMES.map(name => `${prefix}${name}`),
    /** Under ~/.config/containers/systemd. */
    quadletFiles: [`${prefix}net.network`, ...ROLES.map(r => `${prefix}${r}.container`), ...VOLUMES.map(v => `${prefix}${v}.volume`)],
    /** Under ~/.config/honcho, mode 0600. */
    apiEnv: `${prefix}api.env`,
    dbEnv: `${prefix}db.env`,
    layoutFile: `${prefix}layout.json`,
  };
}

export interface GeneratedFile { name: string; content: string }

function unit(sections: Array<[string, Array<[string, string | number]>]>): string {
  return sections.map(([name, lines]) => `[${name}]\n${lines.map(([k, v]) => `${k}=${v}`).join("\n")}\n`).join("\n");
}

/**
 * The quadlet files for ~/.config/containers/systemd of the layout's user.
 * Env files live in ~/.config/honcho (%h/.config/honcho), written by the
 * server-side scripts, because they hold secrets generated on the server.
 */
export function quadletFiles(input: PodmanLayout): GeneratedFile[] {
  const l = podmanLayout(input);
  const n = layoutNames(l.prefix);
  const envDir = "%h/.config/honcho";
  const header = (description: string): [string, Array<[string, string]>] => ["Unit", [["Description", description]]];
  const label: [string, string] = ["Label", PODMAN_LABEL];
  const common = (role: Role): Array<[string, string]> => [["ContainerName", n.container(role)], ["Network", `${n.network}.network`], label];
  const service = (extra: Array<[string, string | number]> = []): [string, Array<[string, string | number]>] =>
    ["Service", [["Restart", "on-failure"], ["RestartSec", 5], ...extra]];
  const install: [string, Array<[string, string]>] = ["Install", [["WantedBy", "default.target"]]];
  const after = (...roles: Role[]): Array<[string, string]> => roles.length ? [["Requires", roles.map(n.unit).join(" ")], ["After", roles.map(n.unit).join(" ")]] : [];

  const files: GeneratedFile[] = [];
  files.push({ name: `${n.network}.network`, content: unit([
    header("Honcho server network (managed by bb)"),
    ["Network", [["NetworkName", n.network], label]],
  ]) });
  for (const v of VOLUMES) files.push({ name: `${n.volume(v)}.volume`, content: unit([
    header(`Honcho ${v} volume (managed by bb)`),
    ["Volume", [["VolumeName", n.volume(v)], label]],
  ]) });

  files.push({ name: `${n.container("db")}.container`, content: unit([
    header("Honcho database: Postgres with pgvector (managed by bb)"),
    ["Container", [
      ...common("db"), ["Image", l.images.postgres],
      ["EnvironmentFile", `${envDir}/${n.dbEnv}`],
      ["Environment", "PGDATA=/var/lib/postgresql/data/pgdata"],
      ["Volume", `${n.volume("db")}.volume:/var/lib/postgresql/data`],
      ["Exec", "postgres -c max_connections=200"],
      ["HealthCmd", "pg_isready -h 127.0.0.1 -U honcho -d honcho"],
      ["HealthInterval", "5s"], ["HealthRetries", "30"],
      ["Notify", "healthy"],
    ]],
    service([["TimeoutStartSec", 300]]), install,
  ]) });

  files.push({ name: `${n.container("cache")}.container`, content: unit([
    header("Honcho cache: valkey (managed by bb)"),
    ["Container", [
      ...common("cache"), ["Image", l.images.cache],
      ["Volume", `${n.volume("cache")}.volume:/data`],
      ["Exec", `valkey-server --bind 0.0.0.0 --protected-mode no --port ${NET_PORTS.cache} --save 60 1`],
    ]],
    service(), install,
  ]) });

  files.push({ name: `${n.container("embeddings")}.container`, content: unit([
    header(`Honcho embeddings: TEI with ${l.embeddingModel} (managed by bb)`),
    ["Container", [
      ...common("embeddings"), ["Image", l.images.embeddings],
      ["Volume", `${n.volume("models")}.volume:/data`],
      ["Environment", "DO_NOT_TRACK=1"],
      ["Exec", `--model-id ${l.embeddingModel} --served-model-name ${l.embeddingModel} --hostname 0.0.0.0 --port ${NET_PORTS.embeddings} --auto-truncate --max-batch-tokens 8192`],
    ]],
    // The first start downloads the model.
    service([["TimeoutStartSec", 900]]), install,
  ]) });

  // The image's own entrypoint runs migrations; configure_embeddings then sets
  // the vector size to the model's (a no-op once it matches).
  const apiStart = "sh -c 'python scripts/provision_db.py && python scripts/configure_embeddings.py --yes && exec fastapi run --host 0.0.0.0 --port 8000 --workers 1 src/main.py'";
  files.push({ name: `${n.container("api")}.container`, content: unit([
    ["Unit", [["Description", "Honcho API (managed by bb)"], ...after("db", "cache")]],
    ["Container", [
      ...common("api"), ["Image", l.images.honcho],
      ["EnvironmentFile", `${envDir}/${n.apiEnv}`],
      ["PublishPort", `${l.bindAddress}:${l.apiPort}:${NET_PORTS.api}`],
      ["Exec", apiStart],
    ]],
    service([["TimeoutStartSec", 300]]), install,
  ]) });

  files.push({ name: `${n.container("deriver")}.container`, content: unit([
    ["Unit", [["Description", "Honcho background processor (managed by bb)"], ...after("db", "cache", "api")]],
    ["Container", [
      ...common("deriver"), ["Image", l.images.honcho],
      ["EnvironmentFile", `${envDir}/${n.apiEnv}`],
      ["Exec", "python -m src.deriver"],
    ]],
    service(), install,
  ]) });
  return files;
}

/** TEI's OpenAI-compatible endpoint inside the network. */
export function embeddingsUrl(prefix: string): string { return `http://${prefix}embeddings:${NET_PORTS.embeddings}/v1`; }
/** The database URI without its password; the scripts insert the password generated on the server. */
export function databaseHost(prefix: string): string { return `${prefix}db:${NET_PORTS.postgres}`; }

/** The env settings the layout itself owns; a migration replaces these in the copied env file. */
export const LAYOUT_ENV_KEYS = ["DB_CONNECTION_URI", "CACHE_URL", "CACHE_ENABLED", "POSTGRES_PASSWORD"] as const;

/**
 * The non-secret part of a new server's API env file. The scripts append the
 * secrets they generate on the server: DB_CONNECTION_URI (with the database
 * password), AUTH_JWT_SECRET and EMBEDDING_LOCAL_API_KEY.
 */
export function baseEnv(input: PodmanLayout): string {
  const l = podmanLayout(input);
  return [
    "# Honcho API and background processor settings (managed by bb).",
    "AUTH_USE_AUTH=true",
    `CACHE_URL=redis://${layoutNames(l.prefix).host("cache")}:${NET_PORTS.cache}/0?suppress=true`,
    "CACHE_ENABLED=true",
    "LOG_LEVEL=INFO",
    "TELEMETRY_ENABLED=false",
    "EMBED_MESSAGES=true",
    `EMBEDDING_VECTOR_DIMENSIONS=${l.embeddingDimensions}`,
    "EMBEDDING_MAX_INPUT_TOKENS=512",
    "EMBEDDING_MODEL_CONFIG__TRANSPORT=openai",
    `EMBEDDING_MODEL_CONFIG__MODEL=${l.embeddingModel}`,
    "EMBEDDING_MODEL_CONFIG__DIMENSIONS_MODE=never",
    `EMBEDDING_MODEL_CONFIG__OVERRIDES__BASE_URL=${embeddingsUrl(l.prefix)}`,
    "EMBEDDING_MODEL_CONFIG__OVERRIDES__API_KEY_ENV=EMBEDDING_LOCAL_API_KEY",
    "",
  ].join("\n");
}

/** Non-secret record of the layout, kept on the server next to the env files. */
export function layoutRecord(input: PodmanLayout): string {
  const l = podmanLayout(input);
  return `${JSON.stringify({ managedBy: "bb", ...l }, null, 2)}\n`;
}

/**
 * Files for the write step, framed one per line as `<dir> <name> <base64>`.
 * `quadlet` goes to ~/.config/containers/systemd, `state` to ~/.config/honcho.
 */
export function encodeFiles(files: Array<GeneratedFile & { dir: "quadlet" | "state" }>): string {
  return files.map(f => `${f.dir} ${f.name} ${Buffer.from(f.content, "utf8").toString("base64")}`).join("\n") + "\n";
}

/** Everything the write step sends for a layout. `withBaseEnv` adds the env template (new servers only). */
export function layoutPayload(layout: PodmanLayout, withBaseEnv: boolean): string {
  const n = layoutNames(layout.prefix);
  return encodeFiles([
    ...quadletFiles(layout).map(f => ({ ...f, dir: "quadlet" as const })),
    { dir: "state", name: n.layoutFile, content: layoutRecord(layout) },
    ...(withBaseEnv ? [{ dir: "state" as const, name: `${n.apiEnv}.base`, content: baseEnv(layout) }] : []),
  ]);
}
