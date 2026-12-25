type Manifest = Record<string, { files: string[] }>;

export function appFiles(manifest: Manifest, source: string, request: string): string[] {
  const key = Object.keys(manifest).find(name => name.replaceAll("\\", "/") === `app/app/${source}.tsx -> ${request}`);
  const files = key && manifest[key]?.files;
  if (!Array.isArray(files) || !files.length ||
      files.some(file => !/^static\/(?:chunks|css)\/[\w.-]+\.(?:js|css)$/u.test(file))) {
    throw new Error("Invalid app dependencies for " + request);
  }
  return files;
}
