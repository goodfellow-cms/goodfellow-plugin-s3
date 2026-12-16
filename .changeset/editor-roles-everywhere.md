---
"goodfellow-plugin-s3": minor
---

On full-stack sites, the `sign` task holds editors to the same rules as the server module, now that Goodfellow 0.18.0 tells a task its server started who asked: only owners have deletes signed, or uploads over a file the site already keeps in the bucket, or uploads where the settings name a folder inside the one the `S3_BUCKET` secret names. Both the task and the server module also sign no uploads or deletes for editors whose limits in the site's permissions leave out the media library, though trying the bucket from the settings screen still works for them. The task now reads `content/media-storage.json` to know which files the bucket keeps, so an owner approves that on the Plugins screen when updating.
