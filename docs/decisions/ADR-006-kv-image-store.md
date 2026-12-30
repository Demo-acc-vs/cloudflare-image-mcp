# ADR-006: Generated Images Live in Workers KV, Because R2 Cannot Be Activated Without a Payment Method

## Status

Accepted

## Date

2026-12-30

## Context

Upstream stores generated images in R2 (`R2StorageService`, binding
`IMAGE_BUCKET`) and serves them back through the Worker's `/images/` proxy.
The binding is required, not optional:

```ts
export interface Env {
  IMAGE_BUCKET: R2Bucket;   // required
  PROVIDER_DB?: D1Database; // optional
```

There is no fallback path, so a deployment without a bucket fails.

R2's free allowance is real — 10 GB of storage and 1M Class A operations a
month — but **activating R2 at all requires a card on file**, because
Cloudflare bills overage against it. The free tier is free; reaching it is
not unconditional.

That is a blocker for deployments where putting a company payment method on
a Cloudflare account is a procurement decision rather than a technical one.
Workers KV has no such gate: it is included in the free Workers plan, needs
no payment method, and the dashboard creates namespaces immediately.

## Decision

Store generated images in Workers KV under a new `IMAGE_KV` binding, and
retire `R2StorageService` along with the `IMAGE_BUCKET` binding.

`KVStorageService` implements the same `ImageStore` surface the generator
already depends on, so the change lands at the existing injection seam:

```ts
this.store = deps?.store ?? new KVStorageService(env);
```

Keys keep R2's `images/<date>/<id>.png` shape, so stored URLs and the
`/images/` proxy route are unchanged.

## Consequences

**`cleanupExpired()` becomes a no-op returning 0.** R2 had no per-object
expiry, so the service swept the bucket itself. KV drops each entry at its
own `expirationTtl`, so there is never anything to delete. The method stays
to satisfy the interface, and its contract — "how many did this sweep
remove" — remains accurate at zero.

**Metadata is budgeted, not truncated at a fixed length.** R2's
`customMetadata` was generous; KV caps the metadata blob at 1024 bytes of
serialized JSON and fails the whole write when it is exceeded. The prompt
preview is therefore shortened by measured byte size, not character count,
so a multibyte prompt cannot cost us the image.

**Reads are eventually consistent.** KV propagates a write globally within
seconds rather than instantly. A client that fetches an image URL from a
different colo in the moment after generation can observe a 404 that
resolves on retry. R2 was strongly consistent here, so this is a genuine
regression — accepted because image URLs are normally fetched by the same
client that just generated them, through the same Worker.

**Per-value ceiling is 25 MB.** Comfortably above any image this service
produces at its supported resolutions, but it is a hard limit where R2's
was effectively unbounded.

**Free-plan write limit is 1,000/day.** Well above the Workers AI image
allowance that feeds it, so inference quota binds first.

**Divergence from upstream.** This fork no longer merges cleanly with
upstream changes to `r2-storage.ts`. The seam is small — one service, one
binding, one serving path — so conflicts should stay contained.
