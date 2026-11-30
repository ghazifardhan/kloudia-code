import type { BunPlugin } from "bun";

const stubReactDevtools: BunPlugin = {
  name: "stub-react-devtools-core",
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
      path: "react-devtools-core",
      namespace: "stub-devtools",
    }));
    build.onLoad({ filter: /.*/, namespace: "stub-devtools" }, () => ({
      contents: "export default { connectToDevTools() {} };",
      loader: "js",
    }));
  },
};

const nodeBuild = await Bun.build({
  entrypoints: ["index.ts"],
  target: "node",
  minify: true,
  outdir: "dist",
  plugins: [stubReactDevtools],
});

if (!nodeBuild.success) {
  console.error("Node bundle failed:", nodeBuild.logs);
  process.exit(1);
}
console.log("✔ Built dist/index.js");

const binBuild = await Bun.build({
  entrypoints: ["index.ts"],
  compile: {
    outfile: "bin/kloudia",
  },
  plugins: [stubReactDevtools],
});

if (!binBuild.success) {
  console.error("Binary compile failed:", binBuild.logs);
  process.exit(1);
}
console.log("✔ Compiled bin/kloudia");
