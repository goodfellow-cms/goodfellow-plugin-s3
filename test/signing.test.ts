import { describe, expect, it } from "vitest";
import { settingsProblems } from "../src/settings.js";
import {
  contentTypeOf,
  credentialsFrom,
  isPinnedPlace,
  keysFrom,
  MAX_BYTES,
  MAX_SIGNED,
  pinnedFrom,
  type SignedRequest,
  serviceAddress,
  signInput,
  signRequests,
} from "../src/signing.js";

const settings = {
  service: "r2",
  location: "0123456789abcdef0123456789abcdef",
  ownAddress: true,
  publicRead: false,
  endpoint: "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
  bucket: "parish-media",
  region: "auto",
  folder: "site/",
  publicUrl: "https://media.example.org",
};
const keys = {
  credentials: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
  place: { bucket: "parish-media", folder: "site/" },
};

describe("signing", () => {
  it("signs each file's upload with its type, for an hour", async () => {
    const [put] = await signRequests(
      { action: "upload", files: [{ address: "/media/a%20b.jpg", type: "image/jpeg", size: 10 }] },
      settings,
      keys,
      new Date("2026-10-25T10:00:00Z"),
    );
    expect(put).toMatchObject({
      method: "PUT",
      address: "/media/a%20b.jpg",
      headers: { "content-type": "image/jpeg" },
    });
    const url = new URL((put as SignedRequest).url);
    expect(url.pathname).toBe("/parish-media/site/a%20b.jpg");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("content-length;content-type;host");
    expect((put as SignedRequest).url).not.toContain("SECRET");
  });

  it("has each upload say anyone may read it where the service needs that, whatever the settings file says", async () => {
    const spaces = {
      ...settings,
      service: "spaces",
      location: "nyc3",
      endpoint: "https://nyc3.digitaloceanspaces.com",
      region: "us-east-1",
      publicRead: true,
    };
    const pinned = { ...keys, place: { ...keys.place, endpoint: "https://nyc3.digitaloceanspaces.com" } };
    // An editor can set publicRead in the settings file, which doesn't make R2's files public.
    const [kept] = await signRequests(
      { action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg", size: 1 }] },
      { ...settings, publicRead: true },
      keys,
    );
    expect((kept as SignedRequest).headers).toEqual({ "content-type": "image/jpeg" });
    const [put] = await signRequests(
      { action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg", size: 1 }] },
      { ...spaces, publicRead: false },
      pinned,
    );
    expect((put as SignedRequest).headers).toEqual({ "content-type": "image/jpeg", "x-amz-acl": "public-read" });
    expect(new URL((put as SignedRequest).url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-length;content-type;host;x-amz-acl",
    );
  });

  it("signs for a service whose buckets' names are unique only in a region only where the secret names the region", async () => {
    const spaces = {
      ...settings,
      service: "spaces",
      location: "nyc3",
      endpoint: "https://nyc3.digitaloceanspaces.com",
      region: "us-east-1",
    };
    const upload = { action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg", size: 1 }] };
    // A secret written before names only the bucket, which another region can have too.
    await expect(signRequests(upload, spaces, keys)).rejects.toThrow(
      /such as https:\/\/nyc3\.digitaloceanspaces\.com\//,
    );
    // The example puts the editors' location in only where it's one the service could have.
    await expect(signRequests(upload, { ...spaces, location: "evil.example/x" }, keys)).rejects.toThrow(
      /such as https:\/\/<region>\.digitaloceanspaces\.com\//,
    );
    const ams = { ...spaces, location: "ams3", endpoint: "https://ams3.digitaloceanspaces.com" };
    const pinned = { ...keys, place: { ...keys.place, endpoint: "https://nyc3.digitaloceanspaces.com" } };
    // An editor moving the settings to another region's bucket of the same name.
    await expect(signRequests(upload, ams, pinned)).rejects.toThrow();
    const [put] = await signRequests(upload, spaces, pinned);
    expect(new URL((put as SignedRequest).url).host).toBe("nyc3.digitaloceanspaces.com");
  });

  it("keeps only the media library's kinds, never what every object has", () => {
    expect(contentTypeOf("/media/a.JPG")).toBe("image/jpeg");
    for (const address of ["/media/a.constructor", "/media/a.__proto__", "/media/a.toString", "/media/a.html"]) {
      expect(contentTypeOf(address), address).toBeUndefined();
    }
  });

  it("refuses a folder with a . or .. part in the settings", () => {
    for (const folder of ["./", "../", "site/../", "site/./x/"]) {
      expect(settingsProblems({ ...settings, folder }), folder).toContain("folder");
    }
    expect(settingsProblems({ ...settings, folder: "site.2026/" })).not.toContain("folder");
  });

  it("chooses each file's type by its address, whatever the browser says it is, and keeps only the media library's kinds", async () => {
    const [jpeg, svg] = await signRequests(
      {
        action: "upload",
        files: [
          { address: "/media/choir.JPG", type: "text/html", size: 1 },
          { address: "/media/logo.svg", type: "image/svg+xml", size: 1 },
        ],
      },
      settings,
      keys,
    );
    expect((jpeg as SignedRequest).headers).toEqual({ "content-type": "image/jpeg" });
    // An SVG opened on its own is downloaded, so a script in it never runs at the bucket's address.
    expect((svg as SignedRequest).headers).toEqual({
      "content-type": "image/svg+xml",
      "content-disposition": "attachment",
    });
    expect(new URL((svg as SignedRequest).url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "content-disposition;content-length;content-type;host",
    );
    for (const address of ["/media/page.html", "/media/code.js", "/media/README", "/media/.htaccess"]) {
      await expect(
        signRequests({ action: "upload", files: [{ address, type: "image/png", size: 1 }] }, settings, keys),
        address,
      ).rejects.toThrow(/isn't a kind of file/);
    }
  });

  it("signs nothing it wasn't made for", async () => {
    expect(() => signInput({ action: "list" })).toThrow();
    expect(() => signInput({ action: "upload", files: [{ address: 1 }] })).toThrow();
    expect(() =>
      signInput({ action: "remove", addresses: Array.from({ length: MAX_SIGNED + 1 }, () => "/media/a.jpg") }),
    ).toThrow();
    await expect(signRequests({ action: "remove", addresses: ["/media/../code.js"] }, settings, keys)).rejects.toThrow(
      /isn't a media address/,
    );
  });

  it("needs both keys", () => {
    expect(credentialsFrom({ S3_ACCESS_KEY_ID: "KEY" })).toBeUndefined();
    expect(credentialsFrom({ S3_ACCESS_KEY_ID: " KEY ", S3_SECRET_ACCESS_KEY: "S" })).toEqual({
      accessKeyId: "KEY",
      secretAccessKey: "S",
    });
  });

  it("signs each upload's size, and refuses one larger than the bucket takes", async () => {
    const [put] = await signRequests(
      { action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg", size: 1234 }] },
      settings,
      keys,
    );
    // Browsers send the size themselves, so it's signed, but not among the headers the frame sends.
    expect((put as SignedRequest).headers).toEqual({ "content-type": "image/jpeg" });
    expect(() => signInput({ action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg" }] })).toThrow();
    expect(() =>
      signInput({ action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg", size: -1 }] }),
    ).toThrow();
    expect(() =>
      signInput({ action: "upload", files: [{ address: "/media/a.jpg", type: "image/jpeg", size: 1.5 }] }),
    ).toThrow();
    expect(() =>
      signInput({ action: "upload", files: [{ address: "/media/big.mp4", type: "video/mp4", size: MAX_BYTES + 1 }] }),
    ).toThrow(/big\.mp4 is larger than/);
  });

  it("signs only for the bucket and folder the site's secrets name, whatever the settings say", async () => {
    const check = { action: "check" };
    await expect(signRequests(check, settings, { ...keys, place: undefined })).rejects.toThrow(
      /add S3_BUCKET to its secrets: the service's address, then the bucket's name/,
    );
    for (const place of [
      { bucket: "other-bucket", folder: "" },
      { bucket: "parish-media", folder: "elsewhere/" },
      { bucket: "parish-media", folder: "site/deeper/" },
    ]) {
      await expect(signRequests(check, settings, { ...keys, place }), JSON.stringify(place)).rejects.toThrow(
        /somewhere other than the bucket and folder/,
      );
    }
    // The settings may keep files in a folder under the one named.
    expect(
      await signRequests(check, settings, { ...keys, place: { bucket: "parish-media", folder: "" } }),
    ).toHaveLength(2);
    expect(isPinnedPlace({ ...settings, folder: "site/2026/" }, { bucket: "parish-media", folder: "site/" })).toBe(
      true,
    );
    expect(isPinnedPlace({ ...settings, folder: "" }, { bucket: "parish-media", folder: "site/" })).toBe(false);
  });

  it("sends requests to the address the service gives, never the settings file's own", async () => {
    const check = { action: "check" };
    // Another bucket's own address, which services read as that bucket, with the pinned bucket's name as the
    // start of the file's path, so the pin would only ever have covered the name.
    for (const endpoint of [
      "https://other-bucket.s3.eu-west-1.amazonaws.com",
      "https://parish-media.s3.eu-west-1.amazonaws.com",
      "https://elsewhere.example.org",
    ]) {
      await expect(signRequests(check, { ...settings, endpoint }, keys), endpoint).rejects.toThrow(
        /but the bucket is at https:\/\/0123456789abcdef0123456789abcdef\.r2\.cloudflarestorage\.com/,
      );
    }
    const aws = {
      ...settings,
      service: "aws",
      location: "eu-west-1",
      endpoint: "https://s3.eu-west-1.amazonaws.com",
      region: "eu-west-1",
    };
    const [put] = await signRequests(check, aws, keys);
    expect(new URL(put?.url ?? "").origin).toBe("https://s3.eu-west-1.amazonaws.com");
    expect(new URL(put?.url ?? "").pathname).toBe("/parish-media/site/.goodfellow-check");
    // The region signed for is the service's too, whatever the file says.
    expect(serviceAddress({ ...aws, region: "us-east-1" }, keys.place)).toEqual({
      endpoint: "https://s3.eu-west-1.amazonaws.com",
      region: "eu-west-1",
    });
    // A region the service wouldn't have can't make an address of its own.
    expect(serviceAddress({ ...aws, location: "eu-west-1.evil.example#" }, keys.place)).toBeUndefined();
    // A secret naming another address is for another service, never this one's.
    const elsewhere = { bucket: "parish-media", folder: "site/", endpoint: "https://minio.example.org" };
    expect(serviceAddress(aws, elsewhere)).toBeUndefined();
    expect(serviceAddress(aws, { ...elsewhere, endpoint: "https://s3.eu-west-1.amazonaws.com" })).toEqual({
      endpoint: "https://s3.eu-west-1.amazonaws.com",
      region: "eu-west-1",
    });
  });

  it("takes a service the plugin doesn't know only at the address the bucket's secret gives", async () => {
    const check = { action: "check" };
    const minio = { ...settings, service: "custom:minio", location: "", endpoint: "https://minio.example.org" };
    await expect(signRequests(check, minio, keys)).rejects.toThrow(/put the service's address before the bucket/);
    const place = pinnedFrom({ S3_BUCKET: "https://MinIO.example.org/parish-media/site/" });
    expect(place).toEqual({ bucket: "parish-media", folder: "site/", endpoint: "https://minio.example.org" });
    const [put] = await signRequests(check, minio, { ...keys, place });
    expect(put?.url).toMatch(/^https:\/\/minio\.example\.org\/parish-media\/site\/\.goodfellow-check\?/);
    await expect(
      signRequests(check, { ...minio, endpoint: "https://other.example.org" }, { ...keys, place }),
    ).rejects.toThrow(/but the bucket is at https:\/\/minio\.example\.org/);
    for (const value of ["ftp://minio.example.org/parish-media", "https://minio.example.org/", "http://10.0.0.1/b"]) {
      expect(pinnedFrom({ S3_BUCKET: value }), value).toBeUndefined();
    }
  });

  it("reads the bucket's secret as a bucket's name and a folder", () => {
    expect(pinnedFrom({ S3_BUCKET: " parish-media " })).toEqual({ bucket: "parish-media", folder: "" });
    expect(pinnedFrom({ S3_BUCKET: "parish-media/site" })).toEqual({ bucket: "parish-media", folder: "site/" });
    expect(pinnedFrom({ S3_BUCKET: "/parish-media/site/2026/" })).toEqual({
      bucket: "parish-media",
      folder: "site/2026/",
    });
    for (const value of ["", "Parish_Media", "parish-media/../x/", "parish-media//x/", "parish-media/a b/"]) {
      expect(pinnedFrom({ S3_BUCKET: value }), value).toBeUndefined();
    }
    expect(keysFrom({ S3_ACCESS_KEY_ID: "KEY", S3_SECRET_ACCESS_KEY: "SECRET", S3_BUCKET: "parish-media" })).toEqual({
      credentials: { accessKeyId: "KEY", secretAccessKey: "SECRET" },
      place: { bucket: "parish-media", folder: "" },
    });
  });
});
