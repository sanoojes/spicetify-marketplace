import { defineConfig } from "vite";
import { spicetify } from "@spicemod/creator/vite";

export default defineConfig({
  plugins: [
    spicetify({
      type: "custom-app",
      name: {
        en: "Marketplace",
        ru: "Маркетплейс",
      },
      entry: {
        app: "src/app.tsx",
        extension: "src/extension/index.tsx",
      },
      icon: {
        default: "src/assets/icon.svg",
        active: "src/assets/icon-filled.svg",
      },
    }),
  ],
});
