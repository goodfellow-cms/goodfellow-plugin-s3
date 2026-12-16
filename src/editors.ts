/**
 * What S3 storage signs for whom, where Goodfellow says who asked: a
 * full-stack site's server module, and the `sign` task when that server
 * started it. Owners have everything signed. Editors upload new files, but
 * only owners delete files kept in the bucket or upload over one, which
 * replaces it, and editors the site's permissions keep from the media library
 * have nothing signed at all.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { MEDIA_STORAGE_FILE, mediaKey, parseStoredMedia } from "./settings.js";
import type { SignInput } from "./signing.js";
import type { PluginEditor } from "./types.js";

/** Why S3 storage won't sign this for this editor, in the editor's words, or `undefined` where it will. */
export async function editorProblem(input: SignInput, editor: PluginEditor, root: string): Promise<string | undefined> {
  if (editor.role === "owner") return undefined;
  // Limits keep an editor to some of the site; the media library, files kept by a plugin included, is theirs only
  // where the limits say so, as in the admin panel.
  if (editor.limits && editor.limits.media !== true && input.action !== "check") {
    return "Your access to the site doesn't include the media library, so S3 storage doesn't sign uploads or deletes for you.";
  }
  if (input.action === "remove") return "Only the site's owners can delete files kept in S3 storage.";
  if (input.action !== "upload") return undefined;
  // An upload to an address the bucket already has replaces that file, which is deleting it as far as visitors can
  // tell, so that's for owners too. Where the list can't be read nothing is refused: the bucket's versioning covers
  // that, as it does deletes.
  const stored = parseStoredMedia(await readFile(join(root, MEDIA_STORAGE_FILE), "utf8").catch(() => undefined));
  // Compared by the object each address signs for, since `/media/%73ermon.mp4` is `/media/sermon.mp4`'s.
  const storedKeys = new Set(Object.keys(stored?.files ?? {}).map(mediaKey));
  storedKeys.delete(undefined);
  const taken = input.files.find(({ address }) => {
    const key = mediaKey(address);
    return key !== undefined && storedKeys.has(key);
  });
  if (!taken) return undefined;
  return `Only the site's owners can replace files kept in S3 storage, such as ${taken.address}. Upload it under another name.`;
}
