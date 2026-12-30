// ============================================================================
// KV Storage Service - Upload, resolve, and expire generated images
// Replaces the R2 object store: Workers KV is on the free Workers plan and
// needs no payment method, where R2 activation does (fork decision, see
// docs/decisions/ADR-006-kv-image-store.md).
// ============================================================================

import type { Env, ImageMetadata } from "../types.js";

/** KV refuses an expirationTtl below this many seconds. */
const MIN_EXPIRATION_TTL_SECONDS = 60;

/**
 * KV caps the metadata blob at 1024 bytes of serialized JSON. The prompt is
 * the only unbounded field, so it carries the budget: the rest (id, model,
 * two timestamps, content type) is small and bounded.
 */
const MAX_METADATA_BYTES = 1024;
const PROMPT_PREVIEW_CHARS = 300;

/**
 * A storage fault: the namespace rejected or failed the write. Distinct from
 * a provider fault, so the generator can tell "our side broke" (500
 * internal_error) from "the provider returned bad data" (502).
 */
export class StorageError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "StorageError";
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** What we persist alongside the bytes. Mirrors R2's customMetadata shape. */
interface StoredMetadata {
  model: string;
  prompt: string;
  createdAt: string;
  expiresAt: string;
  contentType: string;
}

export class KVStorageService {
  private kv: KVNamespace;
  private expiryHours: number;
  private timezone: string;

  constructor(env: Env) {
    this.kv = env.IMAGE_KV;
    this.expiryHours = parseInt(env.IMAGE_EXPIRY_HOURS || "24", 10);
    // Default to UTC if TZ is not set
    this.timezone = env.TZ || "UTC";
  }

  /**
   * Store a generated image in KV. Returns its id, URL, and expiry.
   *
   * The key keeps R2's `images/<date>/<id>.png` shape so stored URLs and the
   * worker's /images/ proxy route are unchanged by the migration.
   */
  async uploadImage(
    imageData: string | ArrayBuffer,
    metadata: Omit<ImageMetadata, "id" | "expiresAt" | "createdAt">
  ): Promise<{ id: string; url: string; expiresAt: number }> {
    const id = this.generateId();
    const timestamp = Date.now();
    const expiresAt = timestamp + this.expiryHours * 60 * 60 * 1000;

    // Convert base64 to ArrayBuffer if needed. A malformed payload (not
    // valid base64) is the provider's fault and must NOT be labeled a
    // storage error: it propagates as-is so the caller sees a 502.
    let body: ArrayBuffer;
    if (typeof imageData === "string") {
      // Check if it's a data URI
      if (imageData.startsWith("data:")) {
        const base64 = imageData.split(",")[1];
        body = this.base64ToArrayBuffer(base64);
      } else {
        body = this.base64ToArrayBuffer(imageData);
      }
    } else {
      body = imageData;
    }

    const datePrefix = this.getDatePrefix(timestamp);
    const key = `images/${datePrefix}/${id}.png`;

    // KV expires the entry itself, so cleanupExpired() has no sweep to do.
    // Floor at the platform minimum: a sub-60s IMAGE_EXPIRY_HOURS would
    // otherwise make every write fail.
    const ttlSeconds = Math.max(
      MIN_EXPIRATION_TTL_SECONDS,
      Math.floor(this.expiryHours * 3600)
    );

    // Only the namespace write is a storage fault; anything above it (bad
    // payload) stays a provider fault.
    try {
      await this.kv.put(key, body, {
        expirationTtl: ttlSeconds,
        metadata: this.buildMetadata({
          model: metadata.model,
          prompt: metadata.prompt,
          createdAt: timestamp,
          expiresAt,
        }),
      });
    } catch (error) {
      throw new StorageError("image upload failed", { cause: error });
    }

    // Generate URL - use worker proxy URL
    const url = `/${key}`;

    return { id, url, expiresAt };
  }

  /**
   * Fetch one stored image by its full key (`images/<date>/<id>.png`), for
   * the worker's /images/ proxy route. Returns null when the key is absent
   * or has already expired.
   */
  async getImage(
    key: string
  ): Promise<{ data: ArrayBuffer; contentType: string } | null> {
    const stored = await this.kv.getWithMetadata<StoredMetadata>(
      key,
      "arrayBuffer"
    );
    if (!stored.value) {
      return null;
    }
    return {
      data: stored.value,
      contentType: stored.metadata?.contentType || "image/png",
    };
  }

  /**
   * Resolve one image by exact id. The id is the key suffix without the
   * extension; substring matches never resolve.
   *
   * KV lists keys but not values, so this is a list-then-get like the R2
   * implementation it replaces.
   */
  async resolveImage(
    id: string
  ): Promise<{ metadata: ImageMetadata; data: ArrayBuffer } | null> {
    const listed = await this.kv.list<StoredMetadata>({
      prefix: "images/",
      limit: 100,
    });

    const match = listed.keys.find(
      (entry) => this.extractIdFromKey(entry.name) === id
    );
    if (!match) {
      return null;
    }

    const stored = await this.kv.getWithMetadata<StoredMetadata>(
      match.name,
      "arrayBuffer"
    );
    if (!stored.value) {
      return null;
    }

    const custom = stored.metadata;
    const metadata: ImageMetadata = {
      id,
      model: custom?.model as string,
      prompt: custom?.prompt as string,
      createdAt: parseInt(custom?.createdAt ?? "", 10),
      expiresAt: parseInt(custom?.expiresAt ?? "", 10),
      parameters: {},
    };

    return { metadata, data: stored.value };
  }

  /**
   * No-op sweep, kept to satisfy the ImageStore contract.
   *
   * R2 had no per-object expiry, so the service swept the bucket itself. KV
   * drops each entry at its own expirationTtl, so there is never anything
   * to delete and the honest count is always zero. Callers treat the return
   * value as "how many did this sweep remove", which remains accurate.
   */
  async cleanupExpired(): Promise<number> {
    return 0;
  }

  // ===== Helper Methods =====

  /**
   * Build the metadata blob, trimming the prompt until the serialized JSON
   * fits KV's 1024-byte ceiling. Oversized metadata fails the whole write,
   * so the prompt preview is sacrificed rather than the image.
   */
  private buildMetadata(input: {
    model: string;
    prompt: string;
    createdAt: number;
    expiresAt: number;
  }): StoredMetadata {
    const base: StoredMetadata = {
      model: input.model,
      prompt: (input.prompt ?? "").substring(0, PROMPT_PREVIEW_CHARS),
      createdAt: String(input.createdAt),
      expiresAt: String(input.expiresAt),
      contentType: "image/png",
    };

    // Multibyte prompts can exceed the byte ceiling well inside the
    // character budget, so measure bytes and shorten until it fits.
    const encoder = new TextEncoder();
    while (
      base.prompt.length > 0 &&
      encoder.encode(JSON.stringify(base)).length > MAX_METADATA_BYTES
    ) {
      base.prompt = base.prompt.substring(
        0,
        Math.floor(base.prompt.length / 2)
      );
    }

    return base;
  }

  /**
   * Get date prefix for folder organization (timezone-aware)
   * @param timestamp Unix timestamp in milliseconds
   * @returns Date string in YYYY-MM-DD format in configured timezone
   */
  private getDatePrefix(timestamp: number): string {
    try {
      // Use Intl.DateTimeFormat for timezone support
      const formatter = new Intl.DateTimeFormat("en-CA", {
        timeZone: this.timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });

      const parts = formatter.formatToParts(new Date(timestamp));
      const year = parts.find((p) => p.type === "year")?.value;
      const month = parts.find((p) => p.type === "month")?.value;
      const day = parts.find((p) => p.type === "day")?.value;

      return `${year}-${month}-${day}`;
    } catch (err) {
      // Fallback to UTC if timezone is invalid
      console.error(
        `Invalid timezone "${this.timezone}", falling back to UTC:`,
        err
      );
      return new Date(timestamp).toISOString().split("T")[0];
    }
  }

  private generateId(): string {
    const timestamp = Date.now().toString(36);
    const random = Math.random().toString(36).substring(2, 10);
    return `${timestamp}-${random}`;
  }

  private extractIdFromKey(key: string): string {
    // Extract ID from key like "images/2024-01-26/abc123-xyz789.png"
    const match = key.match(/images\/[\d-]+\/([^.]+)\.png/);
    return match ? match[1] : key;
  }

  private base64ToArrayBuffer(base64: string): ArrayBuffer {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes.buffer;
  }
}
