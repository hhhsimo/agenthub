import type { FastifyInstance } from "fastify";
import multipart from "@fastify/multipart";
import { ApiError } from "./types.js";
import { systemInfo } from "./system.js";
import { listApps, listDisplays, listWindows, openOnHost, screenshot, type OpenBody, type ShotOptions } from "./screen.js";
import { AUDIO_TYPES, MAX_AUDIO_BYTES, extForMime, transcribe, warmupWhisper } from "./transcribe.js";
import { tr } from "./i18n.js";

/** Routes ajoutées par étapes : transcription, système, tmux. */
export async function registerExtraRoutes(app: FastifyInstance) {
  await registerTranscribe(app);
  app.get("/api/system", { logLevel: "warn" }, async () => systemInfo());

  // Écran & lancement (contrat §7 bis)
  app.get("/api/screen/displays", async () => ({ displays: await listDisplays() }));
  app.get("/api/screen/windows", async (req) => ({ windows: await listWindows((req.query as { app?: string }).app) }));
  app.get("/api/screen/shot", { logLevel: "warn" }, async (req, reply) => {
    const img = await screenshot(req.query as ShotOptions);
    return reply.header("Content-Type", "image/jpeg").header("Cache-Control", "no-store").send(img);
  });
  app.get("/api/apps", async () => ({ apps: await listApps() }));
  app.post("/api/open", async (req) => {
    await openOnHost((req.body ?? {}) as OpenBody);
    return { ok: true };
  });
  app.addHook("onReady", async () => {
    void warmupWhisper((m) => app.log.info(m));
  });
}

async function registerTranscribe(app: FastifyInstance) {
  await app.register(async (scope) => {
    await scope.register(multipart, { limits: { fileSize: MAX_AUDIO_BYTES, files: 1 } });
    // Corps brut audio/* (Content-Type: audio/webm, etc.)
    scope.addContentTypeParser(Object.keys(AUDIO_TYPES), { parseAs: "buffer", bodyLimit: MAX_AUDIO_BYTES }, (_req, body, done) =>
      done(null, body),
    );

    scope.post("/api/transcribe", { bodyLimit: MAX_AUDIO_BYTES }, async (req) => {
      const lang = String((req.query as { lang?: string }).lang ?? "fr").toLowerCase();
      let audio: Buffer;
      let ext: string | undefined;
      if (req.isMultipart()) {
        const file = await req.file();
        if (!file || file.fieldname !== "audio") throw new ApiError(400, "bad_request", tr`Champ fichier "audio" manquant`);
        audio = await file.toBuffer();
        if (file.file.truncated) throw new ApiError(413, "payload_too_large", tr`Audio > 25 Mo`);
        ext = extForMime(file.mimetype) ?? file.filename?.split(".").pop()?.toLowerCase();
        if (ext && !Object.values(AUDIO_TYPES).includes(ext)) ext = undefined;
      } else {
        ext = extForMime(req.headers["content-type"]);
        audio = req.body as Buffer;
      }
      if (!ext) throw new ApiError(415, "unsupported_media", tr`Format audio non géré (acceptés : ${Object.keys(AUDIO_TYPES).join(", ")})`);
      if (!Buffer.isBuffer(audio) || audio.length === 0) throw new ApiError(400, "bad_request", tr`Audio vide`);
      return transcribe(audio, ext, lang);
    });
  });
}
