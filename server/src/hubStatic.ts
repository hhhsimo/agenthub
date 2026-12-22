import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FastifyInstance } from "fastify";
import { tr } from "./i18n.js";

/**
 * Sert le hub construit (hub-dist/, `npm run build` à la racine) sur la même adresse que l'API, sans token :
 * l'appli s'ouvre dans n'importe quel navigateur du réseau, puis demande le token.
 * /api et /ws gardent l'authentification.
 */

const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../hub-dist");
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

export function isHubPath(url: string): boolean {
  return !url.startsWith("/api") && !url.startsWith("/ws");
}

export function registerHubStatic(app: FastifyInstance) {
  app.get("/*", { logLevel: "warn" }, async (req, reply) => {
    if (!isHubPath(req.url)) return reply.code(404).send({ error: { code: "not_found", message: tr`Route inconnue` } });
    const urlPath = decodeURIComponent((req.url.split("?")[0] || "/").replace(/\/+$/, "") || "/");
    if (!fs.existsSync(path.join(DIST, "index.html"))) {
      return reply.code(404).type("text/plain; charset=utf-8").send(tr`Hub non construit : lance \`npm run build\` à la racine d'agenthub.`);
    }
    let file = path.resolve(DIST, "." + (urlPath === "/" ? "/index.html" : urlPath));
    if (!file.startsWith(DIST + path.sep)) return reply.code(404).send();
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
      // Route de l'appli (SPA) → index.html ; fichier manquant avec extension → 404.
      if (path.extname(urlPath)) return reply.code(404).type("text/plain").send(tr`Introuvable`);
      file = path.join(DIST, "index.html");
    }
    const rel = path.relative(DIST, file);
    const immutable = rel.startsWith("assets" + path.sep);
    reply
      .type(TYPES[path.extname(file)] ?? "application/octet-stream")
      .header("Cache-Control", immutable ? "public, max-age=31536000, immutable" : "no-cache");
    return reply.send(fs.createReadStream(file));
  });
}
