import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { s3Server } from "../src/server.js";
import { MEDIA_STORAGE_FILE, SETTINGS_FILE, settingsText } from "../src/settings.js";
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
const editor = { login: "alice", role: "editor" as const };

describe("the server module", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "s3-server-"));
    await mkdir(join(root, "content"));
    await writeFile(join(root, SETTINGS_FILE), settingsText(settings));
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  const ask = (body: unknown) =>
    new Request("https://parish.example/api/goodfellow/plugins/goodfellow-plugin-s3/sign", {
      method: "POST",
      body: JSON.stringify(body),
    });

  it("signs uploads straight away for editors, with the keys in the server's environment", async () => {
    const answer = s3Server({
      root,
      env: { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET: "parish-media" },
    });
    const response = await answer(ask({ action: "check" }), { path: "sign", editor });
    expect(response.status).toBe(200);
    const { requests } = (await response.json()) as {
      requests: { method: string; url: string; headers: Record<string, string> }[];
    };
    const s3 = fakeS3({ keys: { KEY: "SECRET" } });
    const put = requests[0] as (typeof requests)[number];
    expect((await s3.fetch(put.url, { method: "PUT", headers: put.headers, body: new Blob(["ok"]) })).status).toBe(200);
    expect((await answer(ask({ action: "steal" }), { path: "sign", editor })).status).toBe(400);
  });

  it("signs deletes for the site's owners only, since editors can be limited to some of the site", async () => {
    const answer = s3Server({
      root,
      env: { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET: "parish-media" },
    });
    const remove = { action: "remove", addresses: ["/media/sermon.mp4"] };
    const refused = await answer(ask(remove), { path: "sign", editor });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ error: "not-allowed", message: expect.stringMatching(/owners/) });
    const owner = { login: "olive", role: "owner" as const };
    expect((await answer(ask(remove), { path: "sign", editor: owner })).status).toBe(200);
    // Editors still upload.
    const upload = { action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg", size: 1 }] };
    expect((await answer(ask(upload), { path: "sign", editor })).status).toBe(200);
  });

  it("signs replacing a file the bucket already keeps for owners only, since that deletes the file before", async () => {
    await writeFile(
      join(root, MEDIA_STORAGE_FILE),
      JSON.stringify({
        version: 1,
        plugin: "goodfellow-plugin-s3",
        url: "https://media.example.org",
        files: { "/media/sermon.mp4": { size: 10 }, "/media/%70salm.mp3": { size: 5 }, "/media/../x": { size: 1 } },
      }),
    );
    try {
      const answer = s3Server({
        root,
        env: { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET: "parish-media" },
      });
      const files = [
        { address: "/media/new.jpg", type: "image/jpeg", size: 1 },
        { address: "/media/sermon.mp4", type: "video/mp4", size: 1 },
      ];
      const refused = await answer(ask({ action: "upload", files }), { path: "sign", editor });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        error: "not-allowed",
        message: expect.stringMatching(/owners can replace.*\/media\/sermon\.mp4/),
      });
      const owner = { login: "olive", role: "owner" as const };
      expect((await answer(ask({ action: "upload", files }), { path: "sign", editor: owner })).status).toBe(200);
      // However the address is spelled, it's the same object.
      for (const address of ["/media/%73ermon.mp4", "/media/sermon%2Emp4"]) {
        const spelled = { action: "upload", files: [{ address, type: "video/mp4", size: 1 }] };
        expect((await answer(ask(spelled), { path: "sign", editor })).status).toBe(403);
      }
      // A stored address spelled with escapes is the same object as the plain one, and one it can't keep stops nothing.
      const psalm = { action: "upload", files: [{ address: "/media/psalm.mp3", type: "audio/mpeg", size: 1 }] };
      expect((await answer(ask(psalm), { path: "sign", editor })).status).toBe(403);
      // New files are still the editors' to upload.
      const fresh = { action: "upload", files: files.slice(0, 1) };
      expect((await answer(ask(fresh), { path: "sign", editor })).status).toBe(200);
    } finally {
      await rm(join(root, MEDIA_STORAGE_FILE), { force: true });
    }
  });

  it("leaves uploads to owners where the settings name a folder the secret doesn't, or one inside its own", async () => {
    const deeper = await mkdtemp(join(tmpdir(), "s3-server-folder-"));
    try {
      await mkdir(join(deeper, "content"));
      await writeFile(join(deeper, SETTINGS_FILE), settingsText({ ...settings, folder: "site/sermons/" }));
      for (const S3_BUCKET of ["parish-media", "parish-media/site/"]) {
        const env = { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET };
        const answer = s3Server({ root: deeper, env });
        const upload = { action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg", size: 1 }] };
        const refused = await answer(ask(upload), { path: "sign", editor });
        expect(refused.status).toBe(403);
        expect(await refused.json()).toMatchObject({ message: expect.stringMatching(/another folder/) });
        const owner = { login: "olive", role: "owner" as const };
        expect((await answer(ask(upload), { path: "sign", editor: owner })).status).toBe(200);
      }
    } finally {
      await rm(deeper, { recursive: true, force: true });
    }
  });

  it("signs no uploads or deletes for editors the site's permissions keep from the media library, only a try of the bucket", async () => {
    const answer = s3Server({
      root,
      env: { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET: "parish-media" },
    });
    const upload = { action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg", size: 1 }] };
    const limited = { ...editor, limits: { media: false } };
    const refused = await answer(ask(upload), { path: "sign", editor: limited });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: "not-allowed",
      message: expect.stringMatching(/media library/),
    });
    expect((await answer(ask({ action: "check" }), { path: "sign", editor: limited })).status).toBe(200);
    const allowed = { ...editor, limits: { media: true } };
    expect((await answer(ask(upload), { path: "sign", editor: allowed })).status).toBe(200);
    const limitedOwner = { login: "olive", role: "owner" as const, limits: {} };
    expect((await answer(ask(upload), { path: "sign", editor: limitedOwner })).status).toBe(200);
  });

  it("signs nothing without the bucket its keys are for", async () => {
    const answer = s3Server({ root, env: { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET" } });
    const response = await answer(ask({ action: "check" }), { path: "sign", editor });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "not-signed", message: expect.stringMatching(/S3_BUCKET/) });
  });

  it("words only its own problems, never another error's message", async () => {
    const answer = s3Server({
      root,
      env: { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET: "parish-media" },
    });
    const broken = new Request("https://parish.example/api/goodfellow/plugins/goodfellow-plugin-s3/sign", {
      method: "POST",
      body: "{not json",
    });
    const response = await answer(broken, { path: "sign", editor });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "not-signed",
      message: "S3 storage was asked for something it doesn't sign.",
    });
    const refused = await answer(ask({ action: "delete-everything" }), { path: "sign", editor });
    expect(await refused.json()).toMatchObject({ message: "S3 storage was asked for something it doesn't sign." });
  });

  it("reads no more of a request than a sign request could be", async () => {
    const answer = s3Server({
      root,
      env: { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET: "parish-media" },
    });
    let pulled = 0;
    // A body with no length that keeps coming, as a client could send.
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(16 * 1024).fill(32));
      },
    });
    const request = new Request("https://parish.example/api/goodfellow/plugins/goodfellow-plugin-s3/sign", {
      method: "POST",
      body: endless,
      duplex: "half",
    } as RequestInit);
    const response = await answer(request, { path: "sign", editor });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ message: "That request is larger than S3 storage signs." });
    expect(pulled).toBeLessThan(10);
    const declared = new Request("https://parish.example/api/goodfellow/plugins/goodfellow-plugin-s3/sign", {
      method: "POST",
      headers: { "content-length": String(10 * 1024 * 1024) },
      body: JSON.stringify({ action: "check" }),
    });
    const refused = await answer(declared, { path: "sign", editor });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toMatchObject({ message: "That request is larger than S3 storage signs." });
    // Refused from its declared length, before any of it was read.
    expect(declared.bodyUsed).toBe(false);
  });

  it("answers only signed-in editors, and leaves it to the CI without keys", async () => {
    const withKeys = s3Server({
      root,
      env: { S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET: "parish-media" },
    });
    expect((await withKeys(ask({ action: "check" }), { path: "sign", editor: null })).status).toBe(401);
    expect((await withKeys(ask({ action: "check" }), { path: "other", editor })).status).toBe(404);
    const without = s3Server({ root, env: {} });
    const response = await without(ask({ action: "check" }), { path: "sign", editor });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "no-keys" });
  });
});
