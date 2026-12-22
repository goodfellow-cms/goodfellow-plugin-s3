---
"goodfellow-plugin-s3": patch
---

On full-stack sites, editors' uploads are signed only in the folder the `S3_BUCKET` secret names, or in the bucket itself where it names none. A site whose settings have a folder its secret doesn't name needs that folder added to the secret, as the S3 storage screen shows it, before its editors can upload again; owners can meanwhile.
