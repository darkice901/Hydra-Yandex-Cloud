import react from "@vitejs/plugin-react";
import {
  defineConfig,
  externalizeDepsPlugin,
  loadEnv,
  swcPlugin,
} from "electron-vite";
import { resolve } from "path";
import svgr from "vite-plugin-svgr";
import { scopeBigPictureCss } from "./src/big-picture/vite-scope-big-picture-css";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd());

  // Loaded from your own .env (see .env.example) — nothing baked in here.
  // These match the same public endpoint variable names Hydra's own
  // official builds use, but you choose what (if anything) to put in
  // your own .env yourself.
  const mainEnvDefine = {
    "import.meta.env.MAIN_VITE_API_URL": JSON.stringify(
      env.MAIN_VITE_API_URL ?? ""
    ),
    "import.meta.env.MAIN_VITE_AUTH_URL": JSON.stringify(
      env.MAIN_VITE_AUTH_URL ?? ""
    ),
    "import.meta.env.MAIN_VITE_WS_URL": JSON.stringify(
      env.MAIN_VITE_WS_URL ?? ""
    ),
    "import.meta.env.MAIN_VITE_NIMBUS_API_URL": JSON.stringify(
      env.MAIN_VITE_NIMBUS_API_URL ?? ""
    ),
    "import.meta.env.MAIN_VITE_CHECKOUT_URL": JSON.stringify(
      env.MAIN_VITE_CHECKOUT_URL ?? ""
    ),
    "import.meta.env.MAIN_VITE_EXTERNAL_RESOURCES_URL": JSON.stringify(
      env.MAIN_VITE_EXTERNAL_RESOURCES_URL ?? ""
    ),
    "import.meta.env.MAIN_VITE_ANALYTICS_API_URL": JSON.stringify(
      env.MAIN_VITE_ANALYTICS_API_URL ?? ""
    ),
    "import.meta.env.MAIN_VITE_LAUNCHER_SUBDOMAIN": JSON.stringify(
      env.MAIN_VITE_LAUNCHER_SUBDOMAIN ?? ""
    ),
  };

  const rendererEnvDefine = {
    "import.meta.env.RENDERER_VITE_EXTERNAL_RESOURCES_URL": JSON.stringify(
      env.RENDERER_VITE_EXTERNAL_RESOURCES_URL ?? ""
    ),
    "import.meta.env.RENDERER_VITE_SENTRY_DSN": JSON.stringify(
      env.RENDERER_VITE_SENTRY_DSN ?? ""
    ),
    "import.meta.env.RENDERER_VITE_REAL_DEBRID_REFERRAL_ID": JSON.stringify(
      env.RENDERER_VITE_REAL_DEBRID_REFERRAL_ID ?? ""
    ),
    "import.meta.env.RENDERER_VITE_TORBOX_REFERRAL_CODE": JSON.stringify(
      env.RENDERER_VITE_TORBOX_REFERRAL_CODE ?? ""
    ),
  };

  return {
    main: {
      define: mainEnvDefine,
      build: {
        sourcemap: true,
      },
      resolve: {
        alias: {
          "@main": resolve("src/main"),
          "@locales": resolve("src/locales"),
          "@resources": resolve("resources"),
          "@shared": resolve("src/shared"),
        },
      },
      plugins: [externalizeDepsPlugin(), swcPlugin()],
    },
    preload: {
      plugins: [externalizeDepsPlugin()],
    },
    bigPicture: {
      define: rendererEnvDefine,
      root: "src/big-picture",
      build: {
        outDir: "out/big-picture",
        rollupOptions: {
          input: resolve("src/big-picture/index.html"),
        },
      },
      css: {
        postcss: {
          plugins: [scopeBigPictureCss()],
        },
      },
      resolve: {
        alias: {
          "@renderer": resolve("src/renderer/src"),
          "@locales": resolve("src/locales"),
          "@shared": resolve("src/shared"),
        },
      },
      plugins: [svgr(), react()],
    },
    renderer: {
      define: rendererEnvDefine,
      build: {
        sourcemap: true,
      },
      esbuild: {
        keepNames: true,
      },
      css: {
        postcss: {
          plugins: [scopeBigPictureCss()],
        },
        preprocessorOptions: {
          scss: {
            api: "modern",
          },
        },
      },
      resolve: {
        alias: {
          "@renderer": resolve("src/renderer/src"),
          "@locales": resolve("src/locales"),
          "@shared": resolve("src/shared"),
        },
      },
      plugins: [svgr(), react()],
    },
  };
});
