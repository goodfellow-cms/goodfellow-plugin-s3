---
"goodfellow-plugin-s3": minor
---

Hardening from a security review. `S3_BUCKET` now starts with the service's address for every service, as the settings screen shows it, so editors can't move the settings to another region; DigitalOcean Spaces and Akamai (Linode) sites need to change theirs, since a bucket in another of their regions can have the same name, and the signer says so until they do. Uploads say anyone may read them only on the services that need it, never because the settings file says so. The signer refuses file names such as `a.constructor`, the settings screen refuses a folder with a `.` or `..` part, and the server module reads at most 64 KB of a sign request, which the admin module keeps its batches to, so uploading many files with long names still works. The release workflow checks the build job's file name.
