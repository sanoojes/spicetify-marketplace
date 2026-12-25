import { defineConfig } from "vite";
import { spicetify } from "@spicemod/creator/vite";

export default defineConfig({
  // react-simple-code-editor ships CJS with `__esModule: true` and `exports.default`.
  // Without this, Vite 8/Rolldown's Node-mode CJS interop wraps it as `{ __esModule, default: Editor }`,
  // causing React error #130 when rendering `<Editor />` in production builds.
  legacy: {
    inconsistentCjsInterop: true
  },
  plugins: [
    spicetify({
      type: "custom-app",
      name: {
        en: "Marketplace",
        ru: "Маркетплейс"
      },
      entry: {
        app: "src/app.tsx",
        extension: "src/extension/index.tsx"
      },
      icon: {
        default: "src/assets/icon.svg",
        active: "src/assets/icon-filled.svg"
      }
    })
  ]
});
