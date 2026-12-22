import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  // date de compilation, affichée dans les Réglages pour vérifier qu'on a la dernière version
  define: { __BUILD_TIME__: JSON.stringify(new Date().toISOString()) },
  plugins: [
    react(),
    VitePWA({
      registerType: "autoUpdate",
      injectRegister: false, // enregistrement fait dans src/lib/update.ts (vérifie souvent + recharge)
      includeAssets: ["icon.svg", "apple-touch-icon.png", "icon-192.png", "icon-512.png"],
      manifest: {
        name: "agenthub",
        short_name: "agenthub",
        description: "Drive Claude Code on your computer, from your phone",
        lang: "en",
        start_url: "/",
        display: "standalone",
        display_override: ["fullscreen", "standalone"],
        orientation: "any",
        background_color: "#111214",
        theme_color: "#111214",
        icons: [
          // PNG d'abord : iOS ignore les SVG (scripts/make-logo.mjs les génère)
          { src: "icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
          { src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          { src: "icon.svg", sizes: "any", type: "image/svg+xml", purpose: "maskable" },
        ],
      },
      workbox: {
        // nouvelle version active tout de suite et prend la main sur l'app ouverte (puis rechargement auto, src/lib/update.ts)
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        navigateFallback: "/index.html",
        // servi par le serveur (même origine que l'API) : ne jamais répondre index.html à la place de l'API ou du WebSocket
        navigateFallbackDenylist: [/^\/api/, /^\/ws/],
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
        // notifications Web Push (v0.8) : réception + toucher → ouvrir la conversation
        importScripts: ["push-sw.js"],
      },
    }),
  ],
  server: { port: 5173 },
  preview: { port: 4173 },
});
