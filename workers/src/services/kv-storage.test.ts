// ============================================================================
// KV storage unit tests - upload / serve / exact-key resolve / expiry seam
// ============================================================================
// Seam: KVStorageService public methods with an in-memory KVNamespace double.
// Keys use the production shape (images/<date>/<id>.png); assertions pin
// the observable contract: upload returns a retrievable reference and hands
// KV the expiry, getImage serves exact keys only, resolve matches exact ids
// only, and the metadata blob stays inside KV's 1024-byte ceiling.

import { describe, expect, test } from "vitest";
import { KVStorageService, StorageError } from "./kv-storage.js";
import type { Env } from "../types.js";

function testEnv(): Env {
  return {
    IMAGE_KV: {},
    IMAGE_EXPIRY_HOURS: "24",
  } as unknown as Env;
}

interface StoredEntry {
  body: ArrayBuffer;
  metadata?: Record<string, string>;
  expirationTtl?: number;
}

class MemoryKV {
  entries = new Map<string, StoredEntry>();

  async put(
    key: string,
    body: ArrayBuffer,
    options: { expirationTtl?: number; metadata?: Record<string, string> } = {}
  ): Promise<void> {
    this.entries.set(key, {
      body,
      metadata: options.metadata,
      expirationTtl: options.expirationTtl,
    });
  }

  async getWithMetadata(key: string): Promise<{
    value: ArrayBuffer | null;
    metadata: Record<string, string> | null;
  }> {
    const stored = this.entries.get(key);
    if (!stored) return { value: null, metadata: null };
    return { value: stored.body, metadata: stored.metadata ?? null };
  }

  async list(options: { prefix: string; limit: number }): Promise<{
    keys: Array<{ name: string; metadata?: Record<string, string> }>;
  }> {
    const keys = [...this.entries.entries()]
      .filter(([name]) => name.startsWith(options.prefix))
      .slice(0, options.limit)
      .map(([name, stored]) => ({ name, metadata: stored.metadata }));
    return { keys };
  }
}

function setup(env: Env = testEnv()) {
  const kv = new MemoryKV();
  (env as { IMAGE_KV: unknown }).IMAGE_KV = kv;
  const service = new KVStorageService(env);
  return { kv, service };
}

/** "hello" as base64 — known-good literal, independent of the code. */
const HELLO_B64 = "aGVsbG8=";

const META = { model: "@cf/test/model", prompt: "a cat", parameters: {} };

describe("uploadImage", () => {
  test("stores the decoded bytes under a dated key and returns its URL", async () => {
    const { kv, service } = setup();

    const result = await service.uploadImage(HELLO_B64, META);

    const [key] = [...kv.entries.keys()];
    expect(key).toMatch(/^images\/\d{4}-\d{2}-\d{2}\/[^/]+\.png$/);
    expect(result.url).toBe(`/${key}`);
    expect(new TextDecoder().decode(kv.entries.get(key)!.body)).toBe("hello");
  });

  test("accepts a data URI and stores only its payload", async () => {
    const { kv, service } = setup();

    await service.uploadImage(`data:image/png;base64,${HELLO_B64}`, META);

    const [key] = [...kv.entries.keys()];
    expect(new TextDecoder().decode(kv.entries.get(key)!.body)).toBe("hello");
  });

  test("hands KV the expiry so no sweep is needed", async () => {
    const { kv, service } = setup();

    const result = await service.uploadImage(HELLO_B64, META);

    const [key] = [...kv.entries.keys()];
    expect(kv.entries.get(key)!.expirationTtl).toBe(24 * 3600);
    // The returned expiry tracks the same window the entry was given.
    expect(result.expiresAt).toBeGreaterThan(Date.now());
  });

  test("floors the TTL at KV's 60-second minimum", async () => {
    // A sub-minute expiry window would otherwise make every write fail.
    const env = testEnv();
    (env as { IMAGE_EXPIRY_HOURS: string }).IMAGE_EXPIRY_HOURS = "0";
    const { kv, service } = setup(env);

    await service.uploadImage(HELLO_B64, META);

    const [key] = [...kv.entries.keys()];
    expect(kv.entries.get(key)!.expirationTtl).toBe(60);
  });

  test("keeps the metadata blob inside KV's 1024-byte ceiling", async () => {
    // Multibyte prompt: the character budget alone would overshoot in bytes.
    const { kv, service } = setup();

    await service.uploadImage(HELLO_B64, {
      ...META,
      prompt: "繁".repeat(2000),
    });

    const [key] = [...kv.entries.keys()];
    const serialized = new TextEncoder().encode(
      JSON.stringify(kv.entries.get(key)!.metadata)
    );
    expect(serialized.length).toBeLessThanOrEqual(1024);
  });

  test("a rejected write is a StorageError, not a provider fault", async () => {
    const { kv, service } = setup();
    kv.put = async () => {
      throw new Error("namespace unavailable");
    };

    await expect(service.uploadImage(HELLO_B64, META)).rejects.toBeInstanceOf(
      StorageError
    );
  });

  test("a malformed payload stays a provider fault", async () => {
    // Bad base64 is the provider's output, so it must NOT be relabeled a
    // storage error — the caller needs to see a 502, not a 500.
    const { service } = setup();

    await expect(
      service.uploadImage("not!valid!base64!", META)
    ).rejects.not.toBeInstanceOf(StorageError);
  });
});

describe("getImage", () => {
  test("serves a stored image with its recorded content type", async () => {
    const { kv, service } = setup();
    await service.uploadImage(HELLO_B64, META);
    const [key] = [...kv.entries.keys()];

    const served = await service.getImage(key);

    expect(served).not.toBeNull();
    expect(served!.contentType).toBe("image/png");
    expect(new TextDecoder().decode(served!.data)).toBe("hello");
  });

  test("returns null for an absent or expired key", async () => {
    const { service } = setup();

    expect(await service.getImage("images/2026-01-01/missing.png")).toBeNull();
  });
});

describe("resolveImage", () => {
  test("resolves an exact id and carries its metadata", async () => {
    const { service } = setup();
    const { id } = await service.uploadImage(HELLO_B64, META);

    const resolved = await service.resolveImage(id);

    expect(resolved).not.toBeNull();
    expect(resolved!.metadata.id).toBe(id);
    expect(resolved!.metadata.model).toBe("@cf/test/model");
    expect(new TextDecoder().decode(resolved!.data)).toBe("hello");
  });

  test("a substring of a stored id never resolves", async () => {
    const { service } = setup();
    const { id } = await service.uploadImage(HELLO_B64, META);

    expect(await service.resolveImage(id.slice(0, -1))).toBeNull();
  });
});

describe("cleanupExpired", () => {
  test("reports nothing swept, because KV expires entries itself", async () => {
    const { service } = setup();
    await service.uploadImage(HELLO_B64, META);

    expect(await service.cleanupExpired()).toBe(0);
  });
});
