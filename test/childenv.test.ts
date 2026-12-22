import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { cacheEnv } from "../src/childenv.ts";

test("cacheEnv points every package manager's cache inside the work folder's .cache", () => {
  const dir = mkdtempSync(join(tmpdir(), "doorknock-childenv-"));
  try {
    const cache = join(dir, ".cache");
    assert.deepEqual(cacheEnv(dir), {
      npm_config_cache: join(cache, "npm"),
      YARN_CACHE_FOLDER: join(cache, "yarn"),
      YARN_GLOBAL_FOLDER: join(cache, "yarn-global"),
      npm_config_store_dir: join(cache, "pnpm-store"),
      BUN_INSTALL_CACHE_DIR: join(cache, "bun")
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a relative work folder still yields absolute cache paths", () => {
  const env = cacheEnv(".work");
  assert.ok(Object.values(env).every((value) => isAbsolute(value) && value.includes(".cache")));
});
