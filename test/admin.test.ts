import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import admin, {
  bucketSecretValue,
  CORS_RULES,
  checkBucket,
  chosenSettings,
  movesStoredFiles,
  reachable,
  shownBucketSecret,
  signed,
} from "../src/admin.js";
import plugin, { SERVICES, s3 } from "../src/index.js";
import { servicesFrom } from "../src/services.js";
import { isServiceAddress, MEDIA_STORAGE_FILE, SETTINGS_FILE, settingsText } from "../src/settings.js";
import sign from "../src/sign.js";
import { MAX_SIGN_BYTES, MAX_SIGNED } from "../src/signing.js";
import type { PluginAdminApi } from "../src/types.js";
import { fakeS3 } from "./fake-s3.js";

const settings = {
  service: "r2",
  location: "0123456789abcdef0123456789abcdef",
  ownAddress: true,
  publicRead: false,
  endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  bucket: "parish-media",
  region: "auto",
  folder: "",
  publicUrl: "https://media.example.org",
};
const secrets = { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET: "parish-media" };

/**
 * The admin panel's side, as a plugin's frame sees it, with files in memory
 * and the `sign` task run as the site's CI would, in a folder of its own
 * holding the site's settings.
 */
async function fakeApi(
  files: Record<string, string>,
  options: {
    secrets?: Record<string, string>;
    server?: (body: string) => { status: number; body: string };
    /** The plugin's description names its server module, but the site has none, as on every static site. */
    noServer?: boolean;
  } = {},
) {
  const root = await mkdtemp(join(tmpdir(), "s3-site-"));
  await mkdir(join(root, "content"));
  if (files[SETTINGS_FILE]) await writeFile(join(root, SETTINGS_FILE), files[SETTINGS_FILE]);
  const tasks: unknown[] = [];
  const api: PluginAdminApi = {
    plugin: {
      name: plugin.name,
      title: plugin.title,
      id: plugin.name,
      permissions: plugin.permissions ?? {},
      ...((options.server || options.noServer) && { server: true }),
    },
    siteUrl: "https://parish.example",
    read: async (paths) => Object.fromEntries(paths.map((path) => [path, files[path] ?? null])),
    publish: async () => ({ published: true }),
    navigate: () => {},
    server: async (_path, init) => {
      if (!options.server) throw new Error("S3 storage has no server here.");
      return options.server(init?.body ?? "");
    },
    secretsHelp: async () => [],
    openSecretsLink: () => {},
    task: async (id, input) => {
      expect(id).toBe("sign");
      tasks.push(input);
      // As the CI's answer comes back: plain data, through JSON.
      return JSON.parse(JSON.stringify(await sign(input, { root, secrets: options.secrets ?? secrets })));
    },
  };
  return { api, tasks, cleanup: () => rm(root, { recursive: true, force: true }) };
}

const media = admin.media;
const configured = { [SETTINGS_FILE]: settingsText(settings) };
const cleanups: (() => Promise<void>)[] = [];

describe("media storage in the admin panel", () => {
  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const cleanup of cleanups.splice(0)) await cleanup();
  });

  const site = async (...args: Parameters<typeof fakeApi>) => {
    const made = await fakeApi(...args);
    cleanups.push(made.cleanup);
    return made;
  };

  it("says what's missing before it takes files", async () => {
    expect(await media.ready((await site({})).api)).toEqual({
      ready: false,
      message: expect.stringContaining("set up"),
      screen: "settings",
    });
    expect(await media.ready((await site(configured)).api)).toEqual({ ready: true });
    const elsewhere = { [SETTINGS_FILE]: settingsText({ ...settings, endpoint: "https://minio.example.org" }) };
    expect(await media.ready((await site(elsewhere)).api)).toMatchObject({
      ready: false,
      message: expect.stringContaining("can't reach https://minio.example.org"),
    });
  });

  it("uploads a batch with one task, and removes files, never holding the keys", async () => {
    const s3 = fakeS3({ keys: { KEY: "SECRET" } });
    vi.stubGlobal("fetch", s3.fetch);
    const { api, tasks } = await site(configured);
    await media.upload(
      [
        { address: "/media/sermon.mp4", type: "video/mp4", size: 5, data: new Blob(["video"]) },
        { address: "/media/choir.jpg", type: "image/jpeg", size: 5, data: new Blob(["photo"]) },
      ],
      api,
    );
    expect([...s3.objects.keys()].sort()).toEqual(["parish-media/choir.jpg", "parish-media/sermon.mp4"]);
    expect(s3.objects.get("parish-media/sermon.mp4")?.type).toBe("video/mp4");
    expect(tasks).toEqual([
      {
        action: "upload",
        files: [
          { address: "/media/sermon.mp4", type: "video/mp4", size: 5 },
          { address: "/media/choir.jpg", type: "image/jpeg", size: 5 },
        ],
      },
    ]);
    // Nothing the browser sends carries the secret key.
    expect(s3.requests.every((request) => !request.url.includes("SECRET"))).toBe(true);
    await media.remove(["/media/sermon.mp4", "/media/choir.jpg"], api);
    expect(s3.objects.size).toBe(0);
    expect(tasks).toHaveLength(2);
  });

  it("signs more files than one request holds a batch at a time", async () => {
    const s3 = fakeS3({ keys: { KEY: "SECRET" } });
    vi.stubGlobal("fetch", s3.fetch);
    const { api, tasks } = await site(configured);
    const files = Array.from({ length: MAX_SIGNED + 5 }, (_, index) => ({
      address: `/media/photo-${index}.jpg`,
      type: "image/jpeg",
      size: 1,
      data: new Blob(["x"]),
    }));
    await media.upload(files, api);
    expect(s3.objects.size).toBe(MAX_SIGNED + 5);
    expect(tasks.map((task) => (task as { files: unknown[] }).files.length)).toEqual([MAX_SIGNED, 5]);
    await media.remove(
      files.map((file) => file.address),
      api,
    );
    expect(s3.objects.size).toBe(0);
    expect(tasks.slice(2).map((task) => (task as { addresses: unknown[] }).addresses.length)).toEqual([MAX_SIGNED, 5]);
  });

  it("keeps each batch to what the server reads, however long the files' addresses are", async () => {
    const s3 = fakeS3({ keys: { KEY: "SECRET" } });
    vi.stubGlobal("fetch", s3.fetch);
    const { api, tasks } = await site(configured);
    // Names in escapes, as names outside ASCII are kept: 100 of them are far more than the server reads.
    const files = Array.from({ length: MAX_SIGNED }, (_, index) => ({
      address: `/media/${"%C3%A9".repeat(150)}-${index}.jpg`,
      type: "image/jpeg",
      size: 1,
      data: new Blob(["x"]),
    }));
    await media.upload(files, api);
    expect(s3.objects.size).toBe(MAX_SIGNED);
    expect(tasks.length).toBeGreaterThan(1);
    for (const task of tasks)
      expect(new TextEncoder().encode(JSON.stringify(task)).byteLength).toBeLessThanOrEqual(MAX_SIGN_BYTES);
    expect(tasks.flatMap((task) => (task as { files: unknown[] }).files)).toHaveLength(MAX_SIGNED);
    await media.remove(
      files.map((file) => file.address),
      api,
    );
    expect(s3.objects.size).toBe(0);
    for (const task of tasks)
      expect(new TextEncoder().encode(JSON.stringify(task)).byteLength).toBeLessThanOrEqual(MAX_SIGN_BYTES);
  });

  it("shows S3_BUCKET once the region is filled in, after the bucket", async () => {
    const { api } = await site({});
    const window = new Window();
    const root = window.document.createElement("div");
    window.document.body.append(root);
    await admin.screens.settings(root as unknown as HTMLElement, api);
    const change = (id: string, value: string) => {
      const control = root.querySelector(`#${id}`) as unknown as HTMLInputElement;
      control.value = value;
      control.dispatchEvent(new window.Event("change") as unknown as Event);
    };
    change("service", "aws");
    change("bucket", "parish-media");
    expect(root.textContent).toContain("Fill in the Region field above");
    change("location", "eu-west-1");
    expect(root.textContent).not.toContain("Fill in the Region field above");
    expect(root.querySelector("pre code")?.textContent).toContain("parish-media");
    await window.happyDOM.close();
  });

  it("says what the site's CI is missing, in words for the editor", async () => {
    const { api } = await site(configured, { secrets: {} });
    await expect(signed(api, { action: "check" })).rejects.toThrow(/S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY/);
    const unset = await site({});
    await expect(
      media.upload([{ address: "/media/a.jpg", type: "image/jpeg", size: 1, data: new Blob(["x"]) }], unset.api),
    ).rejects.toThrow(/set up/);
  });

  it("says when the site's secrets don't name the bucket, or name another", async () => {
    const { api } = await site(configured, { secrets: { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET" } });
    await expect(signed(api, { action: "check" })).rejects.toThrow(/add S3_BUCKET/);
    const other = await site(configured, { secrets: { ...secrets, S3_BUCKET: "other-bucket" } });
    await expect(signed(other.api, { action: "check" })).rejects.toThrow(/somewhere other than the bucket/);
  });

  it("sends nothing to an address it wasn't signed for", async () => {
    const s3 = fakeS3({ keys: { KEY: "SECRET" } });
    const sent: string[] = [];
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push(String(input));
      return s3.fetch(input, init);
    });
    const requests = [
      {
        method: "PUT",
        address: "/media/a.jpg",
        url: "https://attacker.example/parish-media/a.jpg?X-Amz-Signature=x",
        headers: {},
      },
    ];
    const { api } = await site(configured, {
      server: () => ({ status: 200, body: JSON.stringify({ requests }) }),
    });
    await expect(
      media.upload([{ address: "/media/a.jpg", type: "image/jpeg", size: 1, data: new Blob(["x"]) }], api),
    ).rejects.toThrow(/wasn't signed for this bucket/);
    // Nor a removal of another file than was asked for.
    const removals = [
      {
        method: "DELETE",
        address: "/media/a.jpg",
        url: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/parish-media/b.jpg",
        headers: {},
      },
    ];
    const other = await site(configured, {
      server: () => ({ status: 200, body: JSON.stringify({ requests: removals }) }),
    });
    await expect(media.remove(["/media/a.jpg"], other.api)).rejects.toThrow(/wasn't signed for this bucket/);
    expect(sent).toEqual([]);
  });

  it("tries the bucket with a test file it removes again", async () => {
    const s3 = fakeS3({ keys: { KEY: "SECRET" } });
    const { api } = await site(configured);
    await checkBucket(api, s3.fetch);
    expect(s3.requests.map((request) => request.method)).toEqual(["PUT", "DELETE"]);
    expect(s3.objects.size).toBe(0);
  });

  it("uses a full-stack site's server where it has the keys, and the CI where it doesn't", async () => {
    const s3 = fakeS3({ keys: { KEY: "SECRET" } });
    let keys = true;
    const server = () =>
      keys ? { status: 200, body: JSON.stringify({ requests: [] }) } : { status: 404, body: '{"error":"no-keys"}' };
    const { api, tasks } = await site(configured, { server });
    expect(await signed(api, { action: "remove", addresses: [] })).toEqual([]);
    expect(tasks).toHaveLength(0);
    keys = false;
    await checkBucket(api, s3.fetch);
    expect(tasks).toEqual([{ action: "check" }]);
  });

  it("asks the CI on a site with no server, where the plugin still says it has a server module", async () => {
    const { api, tasks } = await site(configured, { noServer: true });
    expect(await signed(api, { action: "remove", addresses: [] })).toEqual([]);
    expect(tasks).toEqual([{ action: "remove", addresses: [] }]);
  });

  it("says what a full-stack site's server refused, rather than asking the CI instead", async () => {
    const server = () => ({
      status: 403,
      body: JSON.stringify({
        error: "not-allowed",
        message: "Only the site's owners can delete files kept in S3 storage.",
      }),
    });
    const { api, tasks } = await site(configured, { server });
    await expect(signed(api, { action: "remove", addresses: ["/media/a.jpg"] })).rejects.toThrow(
      /Only the site's owners/,
    );
    expect(tasks).toHaveLength(0);
  });

  it("says when a full-stack site's server fails, rather than asking the CI without a word", async () => {
    const answers: { status: number; body: string }[] = [
      { status: 500, body: "Internal Server Error" },
      { status: 200, body: "<html>A proxy's page</html>" },
      { status: 401, body: '{"error":"signed-out"}' },
    ];
    const { api, tasks } = await site(configured, {
      server: () => answers.shift() as { status: number; body: string },
    });
    await expect(signed(api, { action: "check" })).rejects.toThrow(/didn't sign the upload \(500\)/);
    await expect(signed(api, { action: "check" })).rejects.toThrow(/didn't answer with signed addresses/);
    await expect(signed(api, { action: "check" })).rejects.toThrow(/signed out/);
    expect(tasks).toHaveLength(0);
  });

  it("reaches only the services its permissions name", () => {
    const connect = plugin.permissions?.connect ?? [];
    expect(reachable("https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", connect)).toBe(true);
    expect(reachable("https://s3.eu-west-1.amazonaws.com", connect)).toBe(true);
    expect(reachable("https://storage.googleapis.com", connect)).toBe(true);
    expect(reachable("https://amazonaws.com.evil.example", connect)).toBe(false);
    expect(reachable("http://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com", connect)).toBe(false);
  });
});

describe("choosing where files are kept", () => {
  const service = (id: string) => SERVICES.find((candidate) => candidate.id === id);
  const form = { location: "", bucket: "parish-media", folder: "", ownAddress: false, publicUrl: "" };

  it("works out a service's address and the bucket's own public address from its region", () => {
    expect(chosenSettings(service("aws"), { ...form, location: "eu-west-1" })).toMatchObject({
      service: "aws",
      endpoint: "https://s3.eu-west-1.amazonaws.com",
      region: "eu-west-1",
      publicUrl: "https://parish-media.s3.eu-west-1.amazonaws.com",
      ownAddress: false,
    });
    // Files in a folder are public under it.
    expect(chosenSettings(service("b2"), { ...form, location: "us-west-004", folder: "site" })).toMatchObject({
      endpoint: "https://s3.us-west-004.backblazeb2.com",
      publicUrl: "https://s3.us-west-004.backblazeb2.com/parish-media/site",
    });
    // Spaces makes each upload readable, since it has no bucket-wide setting.
    expect(chosenSettings(service("spaces"), { ...form, location: "nyc3" })).toMatchObject({ publicRead: true });
  });

  it("asks for the address R2 shows, and an account ID that looks like one", () => {
    const r2 = service("r2");
    expect(chosenSettings(r2, { ...form, location: "nope" })).toMatch(/Account ID should look like/);
    expect(chosenSettings(r2, { ...form, location: "0123456789abcdef0123456789abcdef" })).toMatch(/public address/);
    expect(
      chosenSettings(r2, {
        ...form,
        location: "0123456789abcdef0123456789abcdef",
        publicUrl: "https://pub-1234.r2.dev",
      }),
    ).toMatchObject({
      endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
      region: "auto",
      publicUrl: "https://pub-1234.r2.dev",
      ownAddress: true,
    });
    expect(chosenSettings(undefined, form)).toMatch(/Choose the service/);
  });

  it("keeps the public address off the site's own domain, where files would run as its pages", () => {
    const r2 = service("r2");
    const chosen = { ...form, location: "0123456789abcdef0123456789abcdef", ownAddress: true };
    expect(
      chosenSettings(r2, { ...chosen, publicUrl: "https://parish.example/media" }, "https://parish.example"),
    ).toMatch(/domain of its own/);
    expect(chosenSettings(r2, { ...chosen, publicUrl: "https://PARISH.example" }, "https://parish.example/")).toMatch(
      /domain of its own/,
    );
    expect(
      chosenSettings(r2, { ...chosen, publicUrl: "https://media.parish.example" }, "https://parish.example"),
    ).toMatchObject({ publicUrl: "https://media.parish.example" });
  });

  it("won't move the site's stored files away by changing where they're kept", () => {
    const saved = { ...settings, folder: "site/" };
    const stored = {
      version: 1 as const,
      plugin: plugin.name,
      url: saved.publicUrl,
      files: { "/media/a.jpg": { size: 1 } },
    };
    expect(movesStoredFiles(saved, saved, stored, plugin.name)).toBeUndefined();
    for (const next of [
      { ...saved, bucket: "other-bucket" },
      { ...saved, folder: "" },
      { ...saved, endpoint: "https://other.r2.cloudflarestorage.com" },
      { ...saved, publicUrl: "https://elsewhere.example.org" },
    ]) {
      expect(movesStoredFiles(saved, next, stored, plugin.name), JSON.stringify(next)).toMatch(/Move them back/);
    }
    expect(movesStoredFiles(saved, saved, { ...stored, plugin: "goodfellow-plugin-other" }, plugin.name)).toMatch(
      /Another plugin/,
    );
    // Without files kept there yet, anything goes.
    expect(movesStoredFiles(saved, { ...saved, bucket: "other-bucket" }, { ...stored, files: {} }, plugin.name)).toBe(
      undefined,
    );
  });

  it("says what the bucket's secret is, and asks the bucket to allow only the frame's requests", () => {
    expect(bucketSecretValue({ bucket: "parish-media", folder: "" })).toBe("parish-media");
    expect(bucketSecretValue({ bucket: "parish-media", folder: "site/" })).toBe("parish-media/site/");
    // The service's address first, so the signer works only with that service and region.
    expect(
      bucketSecretValue({ service: "aws", endpoint: "https://s3.eu-west-1.amazonaws.com", bucket: "b1", folder: "" }),
    ).toBe("https://s3.eu-west-1.amazonaws.com/b1");
    expect(
      bucketSecretValue({ service: "custom:minio", endpoint: "https://minio.example.org", bucket: "b1", folder: "s/" }),
    ).toBe("https://minio.example.org/b1/s/");
    // Never an address the signer would refuse, which would leave the bucket unpinned.
    expect(
      bucketSecretValue({ service: "custom:minio", endpoint: "https://MinIO.example.org/", bucket: "b1", folder: "" }),
    ).toBe("https://minio.example.org/b1");
    expect(
      bucketSecretValue({ service: "custom:minio", endpoint: "http://minio.example.org", bucket: "b1", folder: "" }),
    ).toBeUndefined();
    expect(bucketSecretValue({ service: "custom:minio", bucket: "b1", folder: "" })).toBeUndefined();
    // On the screen: nothing until a service is chosen, as where saved settings name one the config no longer adds.
    const aws = SERVICES.find((service) => service.id === "aws");
    expect(shownBucketSecret(undefined, "", "b1", "s")).toEqual({ missing: "service" });
    expect(shownBucketSecret(aws, "eu-west-1", "b1", "s")).toEqual({
      value: "https://s3.eu-west-1.amazonaws.com/b1/s/",
    });
    expect(shownBucketSecret(aws, "eu-west-1", " ", "")).toBeUndefined();
    // No address before the region is one the service could have: "s3..amazonaws.com" would be shown otherwise.
    expect(shownBucketSecret(aws, "", "b1", "")).toEqual({ missing: "location" });
    expect(shownBucketSecret(aws, "eu west", "b1", "")).toEqual({ missing: "location" });
    expect(isServiceAddress("https://s3..amazonaws.com")).toBe(false);
    expect(isServiceAddress("https://.digitaloceanspaces.com")).toBe(false);
    expect(isServiceAddress("https://s3.eu-west-1.amazonaws.com")).toBe(true);
    const minio = servicesFrom({
      services: [{ id: "minio", name: "MinIO", endpoint: "https://minio.example.org" }],
    }).at(-1);
    expect(shownBucketSecret(minio, "", "b1", "")).toEqual({ value: "https://minio.example.org/b1" });
    expect(shownBucketSecret(minio && { ...minio, endpoint: () => "http://minio.example.org" }, "", "b1", "")).toEqual({
      missing: "address",
    });
    expect(JSON.parse(CORS_RULES)).toEqual([
      {
        AllowedOrigins: ["*"],
        AllowedMethods: ["PUT", "DELETE"],
        AllowedHeaders: ["content-type", "content-disposition", "x-amz-acl"],
        MaxAgeSeconds: 3600,
      },
    ]);
  });

  it("offers services a site's config adds, and lets its screen reach them", () => {
    const options = {
      services: [
        {
          id: "minio",
          name: "Our MinIO",
          endpoint: "https://minio.example.org/",
          publicUrl: "https://media.example.org/{bucket}",
        },
      ],
    };
    const minio = servicesFrom(options).find((candidate) => candidate.id === "custom:minio");
    expect(chosenSettings(minio, form)).toMatchObject({
      endpoint: "https://minio.example.org",
      region: "us-east-1",
      publicUrl: "https://media.example.org/parish-media",
    });
    const configured = s3(options);
    expect(configured.permissions?.connect).toContain("https://minio.example.org");
    expect(configured.options).toEqual(options);
    expect(servicesFrom({ services: [{ id: "broken" }] })).toHaveLength(SERVICES.length);
    // Never a service at an address the signer would refuse.
    const plain = { id: "plain", name: "Plain", endpoint: "http://minio.example.org" };
    expect(servicesFrom({ services: [plain] })).toHaveLength(SERVICES.length);
    expect(servicesFrom({ services: [{ ...plain, endpoint: "http://localhost:9000" }] })).toHaveLength(
      SERVICES.length + 1,
    );
  });
});

describe("the plugin", () => {
  it("asks for its settings, its keys in the site's secrets, and a task to sign with them", () => {
    expect(plugin.permissions?.files).toEqual([SETTINGS_FILE, MEDIA_STORAGE_FILE]);
    expect(plugin.permissions?.secrets).toEqual(["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_BUCKET"]);
    expect(plugin.permissions?.read).toEqual([SETTINGS_FILE, MEDIA_STORAGE_FILE]);
    expect(plugin.tasks?.map((task) => [task.id, task.module])).toEqual([["sign", "goodfellow-plugin-s3/sign"]]);
    expect(plugin.server).toBe("goodfellow-plugin-s3/server");
    // R2 takes 5 MiB less than S3 in one upload.
    expect(plugin.mediaStorage?.maxBytes).toBe(5 * 1024 ** 3 - 5 * 1024 ** 2);
    expect(plugin.admin).toBe("goodfellow-plugin-s3/admin");
  });
});
