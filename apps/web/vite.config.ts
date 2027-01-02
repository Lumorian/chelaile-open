import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";

/**
 * 构建完成后把完整的 dist 文件清单和内容 hash 注入 sw.js。
 * 这样离线缓存一定包含 Vite 生成的 hashed assets，并且每次构建自动更新缓存版本。
 */
function swPrecachePlugin(): Plugin {
  let outDir = "";
  return {
    name: "chelaile-sw-precache",
    apply: "build",
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const walk = async (dir: string, prefix = ""): Promise<string[]> => {
        const entries = await readdir(dir, { withFileTypes: true });
        const files: string[] = [];
        for (const entry of entries) {
          const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            files.push(...(await walk(join(dir, entry.name), rel)));
          } else if (entry.isFile()) {
            files.push(rel.split(sep).join("/"));
          }
        }
        return files;
      };

      const allFiles = await walk(outDir);
      const precache = [
        "/",
        "/index.html",
        ...allFiles
          .filter((file) => file !== "sw.js" && !file.endsWith(".map"))
          .map((file) => "/" + file)
      ];
      const shell = [...new Set(precache)].sort((a, b) => {
        if (a === "/") return -1;
        if (b === "/") return 1;
        if (a === "/index.html") return b === "/" ? 1 : -1;
        if (b === "/index.html") return 1;
        return a.localeCompare(b);
      });

      const hash = createHash("sha256");
      for (const file of [...allFiles].sort()) {
        hash.update(file);
        hash.update(await readFile(join(outDir, file)));
      }
      const cacheName = "chelaile-shell-" + hash.digest("hex").slice(0, 12);

      const swPath = join(outDir, "sw.js");
      let sw = await readFile(swPath, "utf8");
      sw = sw.replace(/^const CACHE_NAME = "[^"]*";/m, `const CACHE_NAME = ${JSON.stringify(cacheName)};`);
      sw = sw.replace(/^const APP_SHELL = \[[\s\S]*?^\];/m, `const APP_SHELL = ${JSON.stringify(shell, null, 2)};`);
      await writeFile(swPath, sw, "utf8");
      console.log(`Service Worker precache: ${shell.length} 个文件，缓存版本 ${cacheName}`);
    }
  };
}

// 开发时把 /api 代理到本地 BFF（packages/server），生产由 BFF 直接托管 dist。
export default defineConfig({
  plugins: [react(), swPrecachePlugin()],
  server: {
    port: 5173,
    proxy: {
      "/api": { target: "http://127.0.0.1:8787", changeOrigin: true }
    }
  },
  build: { outDir: "dist", sourcemap: true }
});
