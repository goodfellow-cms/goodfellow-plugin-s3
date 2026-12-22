import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MEDIA_STORAGE_FILE, SETTINGS_FILE, settingsText } from "../src/settings.js";
import sign from "../src/sign.js";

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
const editor = { login: "alice", role: "editor" as const };
const owner = { login: "olive", role: "owner" as const };
const upload = (address: string) => ({ action: "upload", files: [{ address, type: "image/jpeg", size: 1 }] });
const remove = { action: "remove", addresses: ["/media/sermon.mp4"] };

describe("the sign task", () => {
  let root: string;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "s3-sign-"));
    await mkdir(join(root, "content"));
    await writeFile(join(root, SETTINGS_FILE), settingsText(settings));
    await writeFile(
      join(root, MEDIA_STORAGE_FILE),
      JSON.stringify({
        version: 1,
        plugin: "goodfellow-plugin-s3",
        url: "https://media.example.org",
        files: { "/media/sermon.mp4": { size: 10 } },
      }),
    );
  });
  afterAll(() => rm(root, { recursive: true, force: true }));

  it("signs everything it's asked where it isn't told who asked, as on static sites", async () => {
    await expect(sign(remove, { root, secrets })).resolves.toHaveLength(1);
    await expect(sign(upload("/media/sermon.mp4"), { root, secrets })).resolves.toHaveLength(1);
  });

  it("leaves deletes and replacing stored files to owners where a full-stack site's server says who asked", async () => {
    await expect(sign(remove, { root, secrets, editor })).rejects.toThrow(/Only the site's owners can delete/);
    await expect(sign(upload("/media/%73ermon.mp4"), { root, secrets, editor })).rejects.toThrow(
      /owners can replace.*\/media\/%73ermon\.mp4/,
    );
    await expect(sign(upload("/media/new.jpg"), { root, secrets, editor })).resolves.toHaveLength(1);
    await expect(sign(remove, { root, secrets, editor: owner })).resolves.toHaveLength(1);
    await expect(sign(upload("/media/sermon.mp4"), { root, secrets, editor: owner })).resolves.toHaveLength(1);
  });

  it("leaves uploads to owners where the settings name a folder inside the secret's", async () => {
    const deeper = await mkdtemp(join(tmpdir(), "s3-sign-folder-"));
    try {
      await mkdir(join(deeper, "content"));
      await writeFile(join(deeper, SETTINGS_FILE), settingsText({ ...settings, folder: "site/sermons/" }));
      const pinned = { ...secrets, S3_BUCKET: "parish-media/site/" };
      await expect(sign(upload("/media/new.jpg"), { root: deeper, secrets: pinned, editor })).rejects.toThrow(
        /another folder than the site's S3_BUCKET secret/,
      );
      await expect(
        sign(upload("/media/new.jpg"), { root: deeper, secrets: pinned, editor: owner }),
      ).resolves.toHaveLength(1);
      // The secret's own folder, as before.
      const exact = { ...secrets, S3_BUCKET: "parish-media/site/sermons/" };
      await expect(sign(upload("/media/new.jpg"), { root: deeper, secrets: exact, editor })).resolves.toHaveLength(1);
      // A secret that names no folder is for the bucket itself, in either way of writing it.
      for (const bucket of ["parish-media", "https://s3.eu-west-1.amazonaws.com/parish-media"]) {
        const whole = { ...secrets, S3_BUCKET: bucket };
        await expect(sign(upload("/media/new.jpg"), { root: deeper, secrets: whole, editor })).rejects.toThrow(
          /another folder than the site's S3_BUCKET secret/,
        );
      }
    } finally {
      await rm(deeper, { recursive: true, force: true });
    }
  });

  it("signs nothing for editors the site's permissions keep from the media library", async () => {
    const limited = { ...editor, limits: {} };
    await expect(sign(upload("/media/new.jpg"), { root, secrets, editor: limited })).rejects.toThrow(
      /doesn't include the media library/,
    );
    const allowed = { ...editor, limits: { media: true } };
    await expect(sign(upload("/media/new.jpg"), { root, secrets, editor: allowed })).resolves.toHaveLength(1);
    // Trying the bucket changes no file of the site's, so it's still signed.
    await expect(sign({ action: "check" }, { root, secrets, editor: limited })).resolves.not.toHaveLength(0);
  });
});
