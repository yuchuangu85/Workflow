import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";

const packageRoot = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
  devDependencies: Record<string, string>;
};
const builderConfig = fs.readFileSync(path.join(packageRoot, "electron-builder.yml"), "utf8");

describe("桌面应用打包配置", () => {
  it("声明 electron-builder，并在打包前构建整个工作区", () => {
    expect(manifest.devDependencies["electron-builder"]).toBe("^25.1.8");
    for (const script of ["dist:mac", "dist:win", "dist:linux"]) {
      expect(manifest.scripts[script]).toContain("pnpm -r --if-present build");
      expect(manifest.scripts[script]).toContain("electron-builder");
    }
  });

  it("把渲染进程产物复制到主进程运行时使用的资源路径", () => {
    expect(builderConfig).toContain("from: ../app-ui/dist");
    expect(builderConfig).toContain("to: app-ui/dist");
  });
});
