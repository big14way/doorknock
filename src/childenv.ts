import { join, resolve } from "node:path";

/**
 * The environment variables that keep every package manager's cache inside the
 * work folder, so a run never grows the machine's own caches and can delete
 * what it downloaded at the next low-disk check. Merge these over the
 * environment a child process inherits.
 */
export const cacheEnv = (workDir: string): Record<string, string> => {
  const cache = join(resolve(workDir), ".cache");
  return {
    npm_config_cache: join(cache, "npm"),
    YARN_CACHE_FOLDER: join(cache, "yarn"),
    YARN_GLOBAL_FOLDER: join(cache, "yarn-global"),
    npm_config_store_dir: join(cache, "pnpm-store"),
    BUN_INSTALL_CACHE_DIR: join(cache, "bun")
  };
};
